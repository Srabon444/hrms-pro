export type TestKey = { kid: string; class: 'licence' | 'lease'; key: string };

const registry = () =>
	(globalThis as { [k: symbol]: TestKey[] | undefined })[Symbol.for('hrms.licence.test-keys')] ?? [];

export const testKeys = (): TestKey[] => registry();
export const testKeysLoaded = (): boolean => registry().length > 0;
