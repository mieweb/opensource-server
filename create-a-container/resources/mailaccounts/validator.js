const { z } = require('zod');
const { MAX_MAIL_FORWARDS, MAX_SEND_LIMIT } = require('../../utils/mail-account');

// JSON body values: no coercion, so `true` or "25" are rejected.
const sendLimit = z.number().int().min(1).max(MAX_SEND_LIMIT);

// Conservative RFC 5321 dot-atom subset; stored lowercase. Alphanumeric
// runs joined by single separators — rejects consecutive dots like "a..b".
const localPart = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:[._+-][a-z0-9]+)*$/, 'invalid local part');

const createMailAccount = z.object({
  externalDomainId: z.coerce.number().int().positive(),
  localPart,
  description: z.string().max(255).nullish(),
  // Admin-only (service enforces); non-admins get the default quota.
  quotaMb: z.coerce.number().int().min(1).max(1048576).optional(),
});

const updateMailAccount = z.object({
  description: z.string().max(255).nullable().optional(),
  enabled: z.boolean().optional(),
  unsubscribeHeaders: z.boolean().optional(),
  // Replaces the whole forwarding set; [] removes forwarding.
  forwards: z
    .array(z.string().trim().toLowerCase().max(254).pipe(z.email('invalid forwarding address')))
    .max(MAX_MAIL_FORWARDS, `at most ${MAX_MAIL_FORWARDS} forwarding addresses`)
    .optional(),
  forwardKeepCopy: z.boolean().optional(),
  // Admin-only (service enforces).
  quotaMb: z.coerce.number().int().min(1).max(1048576).optional(),
  // Owners may only tighten these (lower a limit, turn headers on); loosening
  // goes through POST /:id/requests. null = unlimited.
  sendLimitHourly: sendLimit.nullable().optional(),
  sendLimitDaily: sendLimit.nullable().optional(),
  // Admin-only ownership transfer — target user's uid (username).
  username: z.string().trim().min(1).max(255).optional(),
});

// Request account changes for admin review, with the PATCH field names; one
// ResourceRequest per field given. null = unlimited.
const accountRequest = z
  .object({
    sendLimitHourly: sendLimit.nullable().optional(),
    sendLimitDaily: sendLimit.nullable().optional(),
    unsubscribeHeaders: z.boolean().optional(),
    comment: z.string().trim().max(1000).nullish(),
  })
  .refine(
    (body) => ['sendLimitHourly', 'sendLimitDaily', 'unsubscribeHeaders'].some((key) => body[key] !== undefined),
    { message: 'sendLimitHourly, sendLimitDaily or unsubscribeHeaders is required', path: ['sendLimitHourly'] },
  );

const idParam = z.object({
  id: z.uuid(),
});

const suppressionParams = z.object({
  id: z.uuid(),
  suppressionId: z.coerce.number().int().positive(),
});

const listQuery = z.object({
  // `?all=true` — admins list every account instead of just their own.
  all: z.literal('true').optional(),
});

module.exports = {
  createMailAccount, updateMailAccount, accountRequest, idParam, suppressionParams, listQuery,
};
