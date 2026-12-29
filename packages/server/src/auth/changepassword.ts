// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { allOk, badRequest, OperationOutcomeError } from '@medplum/core';
import type { Login, Reference, User } from '@medplum/fhirtypes';
import bcrypt from 'bcrypt';
import type { Request, Response } from 'express';
import { body } from 'express-validator';
import { pwnedPassword } from 'hibp';
import { getAuthenticatedContext } from '../context';
import { sendOutcome } from '../fhir/outcomes';
import { makeValidationMiddleware } from '../util/validator';
import { setPassword } from './setpassword';

export const changePasswordValidator = makeValidationMiddleware([
  body('oldPassword').notEmpty().withMessage('Missing oldPassword'),
  body('newPassword').isLength({ min: 8 }).withMessage('Invalid password, must be at least 8 characters'),
]);

export async function changePasswordHandler(req: Request, res: Response): Promise<void> {
  const ctx = getAuthenticatedContext();

  const user = await ctx.systemRepo.readReference<User>(ctx.membership.user as Reference<User>);

  await changePassword({
    user,
    oldPassword: req.body.oldPassword,
    newPassword: req.body.newPassword,
    currentLogin: ctx.login,
  });

  sendOutcome(res, allOk);
}

export interface ChangePasswordRequest {
  user: WithId<User>;
  oldPassword: string;
  newPassword: string;
  currentLogin: Login;
}

async function changePassword(request: ChangePasswordRequest): Promise<void> {
  const oldPasswordHash = request.user.passwordHash;
  if (!oldPasswordHash) {
    throw new OperationOutcomeError(badRequest('Existing password not set', 'oldPassword'));
  }

  const bcryptResult = await bcrypt.compare(request.oldPassword, oldPasswordHash);
  if (!bcryptResult) {
    throw new OperationOutcomeError(badRequest('Incorrect password', 'oldPassword'));
  }

  const numPwns = await pwnedPassword(request.newPassword);
  if (numPwns > 0) {
    throw new OperationOutcomeError(badRequest('Password found in breach database', 'newPassword'));
  }

  await setPassword(request.user, request.newPassword, { currentLogin: request.currentLogin });
}
