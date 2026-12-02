const { z } = require('zod');
const { ResourceRequest } = require('../../models');

// JSON clients send numbers, URL/query params and older clients send numeric
// strings. Blank strings and null stay invalid instead of coercing to 0.
const intLike = (schema) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), schema);

const siteId = (message) => intLike(z.number({ error: message }).int({ error: message }).positive({ error: message }));
const nonNegativeInt = (message) => intLike(z.number({ error: message }).int({ error: message }).min(0, { error: message }));

const resourceTypeMessage = `resourceType must be one of: ${ResourceRequest.VALID_RESOURCE_TYPES.join(', ')}`;

const createRequest = z.object({
  siteId: siteId('siteId is required'),
  hostname: z
    .string({ error: 'hostname is required' })
    .trim()
    .toLowerCase()
    .min(1, { error: 'hostname is required' })
    .max(255),
  resourceType: z.enum(ResourceRequest.VALID_RESOURCE_TYPES, { error: resourceTypeMessage }),
  value: nonNegativeInt('value must be a non-negative integer'),
  comment: z.string().nullish(),
});

const reviewRequest = z.object({
  adminComment: z.string().nullish(),
});

const listQuery = z.object({
  // "closed" is shorthand for approved + denied.
  status: z.enum(['pending', 'approved', 'denied', 'closed']).optional(),
  siteId: siteId('siteId must be a positive integer').optional(),
});

const idParam = z.object({
  id: intLike(z.number().int().positive()),
});

const effectiveParams = z.object({
  siteId: siteId('siteId must be a positive integer'),
  hostname: z.string().min(1),
  username: z.string().min(1),
});

module.exports = { createRequest, reviewRequest, listQuery, idParam, effectiveParams };
