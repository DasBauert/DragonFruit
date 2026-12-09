import { isExperimentEnabled } from '@/features/experiments/experimentsRegistry';

/** The experiment that offers ball tips next to the disk tip. */
export const BALL_TIPS_EXPERIMENT_ID = 'ball-tips';

/**
 * Whether the support settings may ask for ball tips.
 *
 * In the app's main thread the experiment decides; with it off, the settings
 * store keeps every tip a disk, so builders, previews and the settings code run
 * as they did before ball tips. Workers and the CLI have no experiment settings
 * (no window): they use the settings they are handed, which the main thread
 * has already gated or a scene file carries.
 */
export function ballTipsAllowed(): boolean {
    return typeof window === 'undefined' || isExperimentEnabled(BALL_TIPS_EXPERIMENT_ID);
}
