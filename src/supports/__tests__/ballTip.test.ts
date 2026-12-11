import assert from 'node:assert/strict';
import test from 'node:test';

import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import {
    getBallRadius,
    getPrintedBall,
    getTipStandoff,
    islandFreeBallRadius,
    withTipType,
} from '../SupportPrimitives/ContactCone/tipGeometry';
import type { ContactCone, ContactSphereProfile, SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import { createDefaultSettings } from '../Settings/types';
import { decodeSupportSettingsHex, encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import type { Vec3 } from '../types';

type BallProfile = SupportTipProfile & ContactSphereProfile;

function ballProfile(overrides: Partial<BallProfile> = {}): BallProfile {
    return {
        type: 'sphere',
        contactDiameterMm: 0.3,
        bodyDiameterMm: 1.0,
        lengthMm: 2.5,
        penetrationMm: 0.1,
        ballDiameterMm: 0.8,
        ...overrides,
    };
}

/** A cone axis tilted `deg` from straight down, leaning toward +x. */
function tiltedAxis(deg: number): Vec3 {
    const rad = (deg * Math.PI) / 180;
    return { x: Math.sin(rad), y: 0, z: -Math.cos(rad) };
}

function sub(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a: Vec3, b: Vec3): number {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

function length(a: Vec3): number {
    return Math.sqrt(dot(a, a));
}

/** Whether `point` lies inside the frustum from `start` to `end` with end radii `r0`, `r1`. */
function insideFrustum(point: Vec3, start: Vec3, end: Vec3, r0: number, r1: number): boolean {
    const axis = sub(end, start);
    const span = length(axis);
    const unit = { x: axis.x / span, y: axis.y / span, z: axis.z / span };
    const rel = sub(point, start);
    const along = dot(rel, unit);
    if (along < -1e-9 || along > span + 1e-9) return false;
    const radial = Math.sqrt(Math.max(0, dot(rel, rel) - along * along));
    return radial <= r0 + ((r1 - r0) * along) / span + 1e-9;
}

function cone(profile: SupportTipProfile, normal: Vec3, surfaceNormal: Vec3): ContactCone {
    return { id: 'c', pos: { x: 0, y: 0, z: 10 }, normal, surfaceNormal, profile };
}

/** The ball's lowest point: where its first layer prints. */
function ballBottom(center: Vec3, radius: number): Vec3 {
    return { x: center.x, y: center.y, z: center.z - radius };
}

const SURFACE_NORMALS: Vec3[] = [
    { x: 0, y: 0, z: -1 },
    { x: Math.sin(0.6), y: 0, z: -Math.cos(0.6) },
    { x: Math.sin(1.2), y: 0.2, z: -Math.cos(1.2) },
    { x: 1, y: 0, z: 0 },
];

test('with island prevention the ball starts inside the cone at every tilt', () => {
    for (let deg = 0; deg <= 89; deg += 1) {
        const axis = tiltedAxis(deg);
        for (const ballDiameterMm of [0.3, 0.6, 1.0, 2.0, 4.0]) {
            for (const surfaceNormal of SURFACE_NORMALS) {
                const profile = ballProfile({ ballDiameterMm });
                const c = cone(profile, axis, surfaceNormal);
                const radius = getBallRadius(profile, axis);
                const standoff = getTipStandoff(c);
                const center = {
                    x: c.pos.x + surfaceNormal.x * standoff,
                    y: c.pos.y + surfaceNormal.y * standoff,
                    z: c.pos.z + surfaceNormal.z * standoff,
                };
                const socket = getFinalSocketPosition(c);
                const ok = insideFrustum(
                    ballBottom(center, radius),
                    center,
                    socket,
                    profile.contactDiameterMm / 2,
                    profile.bodyDiameterMm / 2,
                );
                assert.ok(ok, `tilt ${deg}°, ball ${ballDiameterMm}mm: the ball's underside is outside the cone`);
            }
        }
    }
});

test('the printed ball keeps that guarantee after the tip shrink and the tip offset', () => {
    for (const deg of [0, 20, 45, 60, 75, 85]) {
        const axis = tiltedAxis(deg);
        for (const tipScale of [1, 0.8, 0.5]) {
            for (const tipOffsetMm of [0, 0.05, 0.3]) {
                const profile = ballProfile({ ballDiameterMm: 2 });
                const c = cone(profile, axis, SURFACE_NORMALS[1]);
                const ball = getPrintedBall({ ...c, profile }, tipOffsetMm, tipScale);
                const ok = insideFrustum(
                    ballBottom(ball.center, ball.radius),
                    ball.center,
                    getFinalSocketPosition(c),
                    (profile.contactDiameterMm / 2) * tipScale,
                    profile.bodyDiameterMm / 2,
                );
                assert.ok(ok, `tilt ${deg}°, shrink ${tipScale}, offset ${tipOffsetMm}: the printed ball starts outside the cone`);
                // The ball, or its neck, still reaches the depth into the model.
                const depth = Math.max(profile.penetrationMm, tipOffsetMm);
                const surfaceNormal = SURFACE_NORMALS[1];
                const deepest = ball.neck
                    ? -dot(sub(ball.neck.end, c.pos), surfaceNormal)
                    : ball.radius - dot(sub(ball.center, c.pos), surfaceNormal);
                assert.ok(deepest >= depth - 1e-9, `reaches ${deepest}mm, wants ${depth}mm`);
            }
        }
    }
});

test('a straight-down cone keeps the authored ball', () => {
    const profile = ballProfile({ ballDiameterMm: 1.2 });
    assert.equal(getBallRadius(profile, tiltedAxis(0)), 0.6);
});

test('a strong tilt shrinks the ball, never below the contact radius', () => {
    const profile = ballProfile({ ballDiameterMm: 2 });
    const mild = getBallRadius(profile, tiltedAxis(30));
    const steep = getBallRadius(profile, tiltedAxis(80));
    assert.ok(mild <= 1 && steep < mild, `expected 1 >= ${mild} > ${steep}`);
    assert.ok(steep >= profile.contactDiameterMm / 2);
    // A cone that leaves the ball upward has nothing under the ball to hold it.
    assert.equal(islandFreeBallRadius(profile, { x: 0, y: 0, z: 1 }), profile.contactDiameterMm / 2);
});

test('island prevention off keeps the authored ball at any tilt', () => {
    const profile = ballProfile({ ballDiameterMm: 2, islandPrevention: false });
    assert.equal(getBallRadius(profile, tiltedAxis(80)), 1);
});

test('the ball reaches its depth into the model', () => {
    const profile = ballProfile({ ballDiameterMm: 1, penetrationMm: 0.15 });
    const axis = tiltedAxis(0);
    const c = cone(profile, axis, { x: 0, y: 0, z: -1 });
    const radius = getBallRadius(profile, axis);
    assert.ok(Math.abs(getTipStandoff(c) - (radius - 0.15)) < 1e-12);
    // A depth past the radius puts the centre on the surface, not inside it.
    const deep = cone(ballProfile({ ballDiameterMm: 1, penetrationMm: 3 }), axis, { x: 0, y: 0, z: -1 });
    assert.equal(getTipStandoff(deep), 0);
});

test('a nib keeps its thickness and its collision override', () => {
    const tip = createDefaultSettings().tip;
    const profile: SupportTipProfile = {
        type: 'disk',
        contactDiameterMm: tip.contactDiameterMm,
        bodyDiameterMm: tip.bodyDiameterMm,
        lengthMm: tip.lengthMm,
        penetrationMm: tip.penetrationMm,
        diskThicknessMm: 0.1,
        maxStandoffMm: 1.5,
        standoffAngleThreshold: Math.PI / 4,
    };
    const surfaceNormal = SURFACE_NORMALS[2];
    const axis = tiltedAxis(40);
    assert.equal(
        getTipStandoff({ normal: axis, surfaceNormal, profile }),
        calculateDiskThickness(surfaceNormal, axis, profile),
    );
    assert.equal(getTipStandoff({ normal: axis, surfaceNormal, profile, diskLengthOverride: 0.7 }), 0.7);
    assert.equal(withTipType(profile, tip), profile);
});

test('ball tip settings turn a builder profile into a ball', () => {
    const tip = { ...createDefaultSettings().tip, type: 'sphere' as const, ballDiameterMm: 0.9, ballIslandPrevention: false };
    const profile = withTipType({
        type: 'disk',
        contactDiameterMm: 0.3,
        bodyDiameterMm: 1,
        lengthMm: 2.5,
        penetrationMm: 0.1,
        diskThicknessMm: 0.1,
        maxStandoffMm: 1.5,
        standoffAngleThreshold: Math.PI / 4,
    }, tip);
    assert.deepEqual(profile, {
        type: 'sphere',
        contactDiameterMm: 0.3,
        bodyDiameterMm: 1,
        lengthMm: 2.5,
        penetrationMm: 0.1,
        ballDiameterMm: 0.9,
        islandPrevention: false,
    });
});

test('the settings code carries the tip shape and the ball', () => {
    const settings = createDefaultSettings();
    settings.tip = { ...settings.tip, type: 'sphere', ballDiameterMm: 0.85, ballIslandPrevention: false };
    const decoded = decodeSupportSettingsHex(encodeSupportSettingsHex(settings));
    assert.ok(decoded);
    assert.equal(decoded.tip.type, 'sphere');
    assert.equal(decoded.tip.ballDiameterMm, 0.85);
    assert.equal(decoded.tip.ballIslandPrevention, false);
});

test('a disk tip keeps the settings code it had before ball tips', () => {
    const settings = createDefaultSettings();
    // Ball fields on a disk tip are not part of its shape, so not of its code.
    settings.tip = { ...settings.tip, type: 'disk', ballDiameterMm: 0.85, ballIslandPrevention: false };
    const hex = encodeSupportSettingsHex(settings);
    assert.equal(hex, encodeSupportSettingsHex(createDefaultSettings()));
    // Version, flags and the 20 fields every code had: 42 bytes.
    assert.equal(hex.length, 84);
    assert.equal(parseInt(hex.slice(2, 4), 16) & 0b110000, 0);
});

test('a disk code decodes as a disk and leaves the ball settings alone', () => {
    const hex = encodeSupportSettingsHex(createDefaultSettings());
    const base = createDefaultSettings();
    base.tip = { ...base.tip, type: 'sphere', ballDiameterMm: 1.25 };
    const decoded = decodeSupportSettingsHex(hex, base);
    assert.ok(decoded);
    assert.equal(decoded.tip.type, 'disk');
    assert.equal(decoded.tip.ballDiameterMm, 1.25);
    assert.equal(decoded.tip.ballIslandPrevention, undefined);
});
