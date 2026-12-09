import assert from 'node:assert/strict';
import test from 'node:test';

import { EXPERIMENTS_ENABLED_STORAGE_KEY, setExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';
import { BALL_TIPS_EXPERIMENT_ID } from '../Settings/ballTipsExperiment';

// The settings store asks the experiment only where there is a window, and
// subscribes to it when it loads, so the window is in place before the store
// is imported (each test imports it).
const events = new EventTarget();
let stored: string | null = null;
installFakeWindow({
    localStorage: {
        getItem: (key: string) => (key === EXPERIMENTS_ENABLED_STORAGE_KEY ? stored : null),
        setItem: (key: string, value: string) => {
            if (key === EXPERIMENTS_ENABLED_STORAGE_KEY) stored = value;
        },
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
});

test('with the ball-tips experiment off, every tip in the settings stays a disk', async () => {
    const { getSettings, setSettings, updateTipProfile } = await import('../Settings/state');
    setExperimentEnabled(BALL_TIPS_EXPERIMENT_ID, false);

    updateTipProfile({ type: 'sphere' });
    assert.equal(getSettings().tip.type, 'disk');

    // A preset, a scene or a pasted code that asks for balls gets disks too.
    setSettings({ ...getSettings(), tip: { ...getSettings().tip, type: 'sphere' } });
    assert.equal(getSettings().tip.type, 'disk');
});

test('with it on, the settings take ball tips, and turning it off takes them out', async () => {
    const { getSettings, updateTipProfile } = await import('../Settings/state');
    setExperimentEnabled(BALL_TIPS_EXPERIMENT_ID, true);

    updateTipProfile({ type: 'sphere', ballDiameterMm: 0.8 });
    assert.equal(getSettings().tip.type, 'sphere');
    assert.equal(getSettings().tip.ballDiameterMm, 0.8);

    setExperimentEnabled(BALL_TIPS_EXPERIMENT_ID, false);
    assert.equal(getSettings().tip.type, 'disk');
});
