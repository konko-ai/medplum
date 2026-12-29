// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  badRequest,
  getReferenceString,
  getStatus,
  isOperationOutcome,
  OperationOutcomeError,
  Operator,
} from '@medplum/core';
import type { User, UserSecurityRequest } from '@medplum/fhirtypes';
import type { SystemRepository } from '../fhir/repo';

type SecurityRequestType = NonNullable<UserSecurityRequest['type']>;

const HOUR_MS = 60 * 60 * 1000;

export const USER_SECURITY_REQUEST_EXPIRATION_MS: Record<SecurityRequestType, number> = {
  reset: HOUR_MS,
  invite: 7 * 24 * HOUR_MS,
  'verify-email': 7 * 24 * HOUR_MS,
};

const MAX_EXPIRATION_MS = Math.max(...Object.values(USER_SECURITY_REQUEST_EXPIRATION_MS));

/**
 * Returns whether a security request is too old to be used.
 * An unused request is never updated, so `lastUpdated` is the time when it was created.
 * @param securityRequest - The request to check.
 * @returns True if the request has expired.
 */
export function isSecurityRequestExpired(securityRequest: UserSecurityRequest): boolean {
  const createdAt = new Date(securityRequest.meta?.lastUpdated ?? 0).getTime();
  return Date.now() >= createdAt + USER_SECURITY_REQUEST_EXPIRATION_MS[securityRequest.type ?? 'reset'];
}

/**
 * Marks a security request as used. Of several concurrent calls with the same request, only one succeeds.
 * @param systemRepo - The system repository to use.
 * @param securityRequest - The request to consume.
 */
export async function consumeSecurityRequest(
  systemRepo: SystemRepository,
  securityRequest: WithId<UserSecurityRequest>
): Promise<void> {
  try {
    await systemRepo.updateResource<UserSecurityRequest>(
      { ...securityRequest, used: true },
      { ifMatch: securityRequest.meta?.versionId }
    );
  } catch (err) {
    if (err instanceof OperationOutcomeError && isOperationOutcome(err.outcome) && getStatus(err.outcome) === 412) {
      throw new OperationOutcomeError(badRequest('Already used'));
    }
    throw err;
  }
}

/**
 * Marks the user's open security requests of the given types as used.
 * @param systemRepo - The system repository to use.
 * @param user - The user whose requests should be retired.
 * @param types - The types of requests to retire.
 */
export async function retireSecurityRequests(
  systemRepo: SystemRepository,
  user: WithId<User>,
  types: UserSecurityRequest['type'][]
): Promise<void> {
  const since = new Date(Date.now() - MAX_EXPIRATION_MS).toISOString();
  await systemRepo.processAllResources<UserSecurityRequest>(
    {
      resourceType: 'UserSecurityRequest',
      count: 1000,
      sortRules: [{ code: '_lastUpdated' }],
      filters: [
        { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
        { code: '_lastUpdated', operator: Operator.GREATER_THAN_OR_EQUALS, value: since },
      ],
    },
    async (securityRequest) => {
      if (!securityRequest.used && types.includes(securityRequest.type)) {
        await systemRepo.patchResource<UserSecurityRequest>('UserSecurityRequest', securityRequest.id, [
          { op: 'add', path: '/used', value: true },
        ]);
      }
    }
  );
}
