import type { Vec3 } from '../../types';
import { calculateDiskThickness } from '../ContactDisk/contactDiskUtils';
import type { ContactSphereProfile, SupportTipProfile } from './types';
import type { TipProfile } from '../../Settings/types';
import { DEFAULT_TIP_BALL_DIAMETER_MM } from '../../Settings/defaults';

type BallTipProfile = SupportTipProfile & ContactSphereProfile;

/**
 * How far from the cone's axis, as a share of the cone's radius there, the
 * ball's lowest point may sit. The rest is room for rasterization to round it.
 */
const ISLAND_FREE_RADIUS_SHARE = 0.9;

/**
 * A ball tip gets this many times the segments of the tip sphere drawn or
 * printed in the same place: one subdivision more, so a ball much wider than
 * the contact stays round. A disk tip keeps its tip sphere as it was.
 */
export const BALL_TIP_SEGMENT_FACTOR = 2;

/**
 * The largest ball whose lowest point lies inside the cone body below it.
 *
 * The cone grows from the ball's centre along `coneAxis`, widening linearly from
 * the contact radius to the body radius. With the axis tilted θ from straight
 * down, the point R below the centre lies R·cosθ along the axis and R·sinθ off
 * it. Inside the cone, every layer of the ball from its lowest point up overlaps
 * the cone in the same layer, so the ball never starts a layer in mid-air.
 */
export function islandFreeBallRadius(profile: SupportTipProfile, coneAxis: Vec3): number {
    const contactRadius = Math.max(0.001, profile.contactDiameterMm / 2);
    const axisLength = Math.hypot(coneAxis.x, coneAxis.y, coneAxis.z);
    const cos = axisLength > 1e-9 ? -coneAxis.z / axisLength : 0;
    // A cone that does not leave the ball downward has nothing under the ball.
    if (cos <= 1e-6) return contactRadius;
    const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
    const coneLength = Math.max(1e-6, profile.lengthMm);
    const widening = (Math.max(contactRadius, profile.bodyDiameterMm / 2) - contactRadius) / coneLength;
    const denominator = sin - ISLAND_FREE_RADIUS_SHARE * widening * cos;
    const insideRadius = denominator > 0 ? (ISLAND_FREE_RADIUS_SHARE * contactRadius) / denominator : Infinity;
    return Math.min(insideRadius, coneLength / cos);
}

/**
 * A ball tip's radius. Never below the contact radius, where the cone's flat end
 * would stand out of the ball; with island prevention (the default), never
 * above `islandFreeBallRadius`.
 */
export function getBallRadius(profile: BallTipProfile, coneAxis: Vec3): number {
    const contactRadius = Math.max(0.001, profile.contactDiameterMm / 2);
    const authored = Math.max(contactRadius, (profile.ballDiameterMm ?? 0) / 2);
    if (profile.islandPrevention === false) return authored;
    return Math.max(contactRadius, Math.min(authored, islandFreeBallRadius(profile, coneAxis)));
}

/** How far a ball's centre sits off the contact point: the ball reaches `penetrationMm` into the model. */
export function getBallStandoff(profile: BallTipProfile, coneAxis: Vec3): number {
    const radius = getBallRadius(profile, coneAxis);
    return radius - Math.min(radius, Math.max(0, profile.penetrationMm ?? 0));
}

/**
 * How far the cone body starts off the contact point along the surface normal:
 * the nib's thickness, the ball's centre, or nothing for a legacy profile.
 */
export function getTipStandoff(cone: {
    normal: Vec3;
    surfaceNormal?: Vec3;
    diskLengthOverride?: number;
    profile: SupportTipProfile;
}): number {
    const { profile } = cone;
    if (profile.type === 'disk') {
        return cone.diskLengthOverride ?? calculateDiskThickness(cone.surfaceNormal ?? cone.normal, cone.normal, profile);
    }
    if (profile.type === 'sphere') return getBallStandoff(profile, cone.normal);
    return 0;
}

/** The radius of the round tip the cone body grows from. */
export function getTipBallRadius(profile: SupportTipProfile, coneAxis: Vec3): number {
    return profile.type === 'sphere' ? getBallRadius(profile, coneAxis) : profile.contactDiameterMm / 2;
}

/**
 * The builders' nib profile, turned into a ball profile when the settings ask
 * for ball tips. Keeps the shared fields (diameters, length, depth).
 */
export function withTipType(profile: SupportTipProfile, tip: Pick<TipProfile, 'type' | 'ballDiameterMm' | 'ballIslandPrevention'>): SupportTipProfile {
    if (tip.type !== 'sphere') return profile;
    return {
        contactDiameterMm: profile.contactDiameterMm,
        bodyDiameterMm: profile.bodyDiameterMm,
        lengthMm: profile.lengthMm,
        penetrationMm: profile.penetrationMm,
        type: 'sphere',
        ballDiameterMm: tip.ballDiameterMm ?? DEFAULT_TIP_BALL_DIAMETER_MM,
        islandPrevention: tip.ballIslandPrevention ?? true,
    };
}

/**
 * The ball as the slicer and the mesh export build it.
 *
 * The centre stays where the preview has it, so the cone keeps its axis, and the
 * radius shrinks with the support-tip shrink like the nib's does. A smaller ball
 * on the same cone keeps its underside inside the cone (the contact radius shrinks
 * with it and the cone only widens faster), so island prevention still holds.
 * Where the ball no longer reaches its depth (the authored one, or the material's
 * tip offset when that is deeper, as for the nib), a neck of contact radius runs
 * from the centre into the model.
 */
export function getPrintedBall(
    cone: { pos: Vec3; normal: Vec3; surfaceNormal?: Vec3; profile: BallTipProfile },
    tipOffsetMm = 0,
    tipScale = 1,
): { center: Vec3; radius: number; neck: { end: Vec3; radius: number } | null } {
    const surfaceNormal = cone.surfaceNormal ?? cone.normal;
    const standoff = getBallStandoff(cone.profile, cone.normal);
    const radius = Math.max(0.001, getBallRadius(cone.profile, cone.normal) * tipScale);
    const depth = Math.max(0, cone.profile.penetrationMm ?? 0, tipOffsetMm);
    const center = {
        x: cone.pos.x + surfaceNormal.x * standoff,
        y: cone.pos.y + surfaceNormal.y * standoff,
        z: cone.pos.z + surfaceNormal.z * standoff,
    };
    const reach = standoff + depth;
    const neck = radius + 1e-6 < reach
        ? {
            end: {
                x: cone.pos.x - surfaceNormal.x * depth,
                y: cone.pos.y - surfaceNormal.y * depth,
                z: cone.pos.z - surfaceNormal.z * depth,
            },
            radius: Math.max(0.001, (cone.profile.contactDiameterMm / 2) * tipScale),
        }
        : null;
    return { center, radius, neck };
}
