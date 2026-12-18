import { AppError } from './errors.js';

export function normalizePhone(value: string): string {
  const normalized = value.trim().replace(/[\s()-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) {
    throw new AppError(
      'INVALID_PHONE_NUMBER',
      'Phone number must be E.164-style, for example +919000000001',
    );
  }
  return normalized;
}

export function maskPhone(phone: string): string {
  return phone.length < 5 ? '***' : `${phone.slice(0, 3)}***${phone.slice(-2)}`;
}
