import { randomBytes } from 'node:crypto';

// Matrix uses a 32-byte Ed25519 seed to represent a server's signing key.
export const generateEd25519RandomSecretKey = () => randomBytes(32);

export const validateFederatedUsername = (username: string) => /^@[^\s:]+:[^\s]+$/.test(username);
