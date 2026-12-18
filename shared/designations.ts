/**
 * Designation names: the built-in list (client/src/lib/designations.json) plus the ones a section admin adds.
 *  - A name is kept in capitals with single spaces.
 *  - Two names are the same designation when they match ignoring case, spaces and punctuation
 *    ("Lab. Attendant" = "LAB ATTENDANT" = "lab-attendant"), so no designation is entered twice.
 */
export const normDesignation = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
export const designationKey = (v: unknown) => normDesignation(v).replace(/[^A-Z0-9]/g, "");
export const DESIGNATION_MAX = 100;
