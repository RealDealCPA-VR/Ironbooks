/**
 * Zod schemas for /api/classes and /api/locations — mirror the inline input
 * types of createClass / createLocation / updateClass / updateLocation (lib/services/dimensions.ts).
 */
import { z } from 'zod';
import { zUuid } from './helpers';

export const createClassSchema = z.object({
  name: z
    .string({ required_error: 'name is required' })
    .trim()
    .min(1, 'Class name is required.')
    .describe('Name of the class, such as "East region".'),
  parentId: zUuid.nullish().describe('Id of an active class (class list) this one is a subclass of; leave out for a top-level class.'),
});
export type CreateClassBody = z.infer<typeof createClassSchema>;

export const createLocationSchema = z.object({
  name: z
    .string({ required_error: 'name is required' })
    .trim()
    .min(1, 'Location name is required.')
    .describe('Name of the location, such as "Downtown store".'),
});
export type CreateLocationBody = z.infer<typeof createLocationSchema>;

/**
 * Only `true`: making an entry inactive is the PATCH of the same path, checked and audited as a
 * delete (lib/agent/operations/classes/lists.ts), so an edit cannot do it on the side.
 */
const makeActiveAgain = (what: 'class' | 'location') =>
  z
    .literal(true, {
      errorMap: () => ({ message: `only true is accepted here; to make a ${what} inactive use Make Inactive` }),
    })
    .optional()
    .describe(`true makes an inactive ${what} active again; leave out to keep it as it is.`);

/** PUT /api/classes/:id — rename, move or make active again (lib/services/dimensions.ts updateClass). */
export const updateClassSchema = z.object({
  name: z
    .string({ invalid_type_error: 'name must be text' })
    .trim()
    .min(1, 'Class name is required.')
    .max(255, 'Class name is too long (255 characters at most).')
    .optional()
    .describe('New name of the class; leave out to keep it.'),
  parentId: zUuid
    .nullable()
    .optional()
    .describe('Id of an active class (class list) to move this one under; null makes it a top-level class; leave out to keep it where it is.'),
  isActive: makeActiveAgain('class'),
});
export type UpdateClassBody = z.infer<typeof updateClassSchema>;

/** PUT /api/locations/:id — rename or make active again (lib/services/dimensions.ts updateLocation). */
export const updateLocationSchema = z.object({
  name: z
    .string({ invalid_type_error: 'name must be text' })
    .trim()
    .min(1, 'Location name is required.')
    .max(255, 'Location name is too long (255 characters at most).')
    .optional()
    .describe('New name of the location; leave out to keep it.'),
  isActive: makeActiveAgain('location'),
});
export type UpdateLocationBody = z.infer<typeof updateLocationSchema>;
