// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { allOk, badRequest, DEFAULT_MAX_SEARCH_COUNT, getReferenceString, Operator } from '@medplum/core';
import type { Login, User, UserSecurityRequest } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { body } from 'express-validator';
import { pwnedPassword } from 'hibp';
import { sendOutcome } from '../fhir/outcomes';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { timingSafeEqualStr } from '../oauth/utils';
import { makeValidationMiddleware } from '../util/validator';
import { consumeSecurityRequest, isSecurityRequestExpired, retireSecurityRequests } from './securityrequest';
import { bcryptHashPassword } from './utils';

export const setPasswordValidator = makeValidationMiddleware([
  body('id').isUUID().withMessage('Invalid request ID'),
  body('secret').notEmpty().withMessage('Missing secret'),
  body('password').isLength({ min: 8 }).withMessage('Invalid password, must be at least 8 characters'),
]);

export async function setPasswordHandler(req: Request, res: Response): Promise<void> {
  const systemRepo = getGlobalSystemRepo();

  const securityRequest = await systemRepo.readResource<UserSecurityRequest>('UserSecurityRequest', req.body.id);

  if (securityRequest.used) {
    sendOutcome(res, badRequest('Already used'));
    return;
  }

  if (securityRequest.type === 'verify-email') {
    sendOutcome(res, badRequest('Invalid request type'));
    return;
  }

  if (isSecurityRequestExpired(securityRequest)) {
    sendOutcome(res, badRequest('Expired'));
    return;
  }

  if (!timingSafeEqualStr(securityRequest.secret, req.body.secret)) {
    sendOutcome(res, badRequest('Incorrect secret'));
    return;
  }

  const user = await systemRepo.readReference(securityRequest.user);

  const numPwns = await pwnedPassword(req.body.password);
  if (numPwns > 0) {
    sendOutcome(res, badRequest('Password found in breach database', 'password'));
    return;
  }

  await setPassword({ ...user, emailVerified: true }, req.body.password, { securityRequest });
  sendOutcome(res, allOk);
}

export interface SetPasswordOptions {
  /** The link that authorizes the change. It is used up only if the password is saved. */
  readonly securityRequest?: WithId<UserSecurityRequest>;
  /** The login that makes the change. It stays active. */
  readonly currentLogin?: Login;
}

/**
 * Sets the user's password, retires the user's open password links and revokes the user's logins.
 * @param user - The user whose password is being set.
 * @param password - The new plaintext password.
 * @param options - Optional link or login that makes the change.
 */
export async function setPassword(user: WithId<User>, password: string, options?: SetPasswordOptions): Promise<void> {
  const passwordHash = await bcryptHashPassword(password);
  const systemRepo = getGlobalSystemRepo();
  await systemRepo.withTransaction(async () => {
    if (options?.securityRequest) {
      await consumeSecurityRequest(systemRepo, options.securityRequest);
    }
    // Requests without a type are accepted by setPasswordHandler too
    await retireSecurityRequests(systemRepo, user, ['reset', 'invite', undefined]);
    await systemRepo.updateResource<User>({ ...user, passwordHash });
  });
  await revokeUserLogins(systemRepo, user, options?.currentLogin);
}

async function revokeUserLogins(
  systemRepo: SystemRepository,
  user: WithId<User>,
  currentLogin: Login | undefined
): Promise<void> {
  // Sorting by _lastUpdated uses cursor pagination, so logins that move to the end when revoked do not shift the pages
  await systemRepo.processAllResources<Login>(
    {
      resourceType: 'Login',
      count: DEFAULT_MAX_SEARCH_COUNT,
      sortRules: [{ code: '_lastUpdated' }],
      filters: [{ code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) }],
    },
    async (login) => {
      if (!login.revoked && login.id !== currentLogin?.id) {
        await systemRepo.patchResource<Login>('Login', login.id, [{ op: 'add', path: '/revoked', value: true }]);
      }
    }
  );
}
