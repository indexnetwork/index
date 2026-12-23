/**
 * Features that ship off. Each is a build-time switch: set the variable to
 * "true" in a deploy's environment (dev only, for now) and rebuild.
 */

/** The opportunity page (/o/:id/page and its link /op/:code). Off unless VITE_OPPORTUNITY_PAGE is "true". */
export const OPPORTUNITY_PAGE = import.meta.env.VITE_OPPORTUNITY_PAGE === "true";
