import type { KeyObject } from 'node:crypto';

type Signer = { kid: string; key: KeyObject };
export declare const TEST_SIGNERS: { licence: Signer; lease: Signer };
