import { describe, expect, it } from 'vitest';
import { MODULES } from '../modules';
import { NAV } from '../nav';
import { isRestricted, SYSTEM_ROLES } from '../rbac/permissions';
import { DISCUSSION_TYPES } from './db/schema/chat';
import { bodySchema, channelSchema, CHAT, messageSchema } from './chat';

const id = '00000000-0000-4000-8000-000000000001';

describe('chat input', () => {
	it('normalises the message body and dedupes mentions', () => {
		expect(messageSchema.parse({ body: '  hi\r\nthere\t ', mentions: [id, id] })).toEqual({
			body: 'hi\nthere',
			mentions: [id]
		});
		expect(messageSchema.safeParse({ body: ' \r\n ', mentions: [] }).success).toBe(false);
		expect(messageSchema.safeParse({ body: 'a\u001bb', mentions: [] }).success).toBe(false);
		expect(messageSchema.safeParse({ body: 'x'.repeat(CHAT.message + 1), mentions: [] }).success).toBe(false);
		expect(messageSchema.safeParse({ body: 'x', mentions: Array(CHAT.mentions + 1).fill(id) }).success).toBe(false);
		expect(messageSchema.safeParse({ body: 'x', mentions: ['nope'] }).success).toBe(false);
	});

	it('takes an optional thread parent and ignores an empty one', () => {
		expect(messageSchema.parse({ body: 'x', mentions: [], parent: id.toUpperCase() }).parent).toBe(id);
		expect(messageSchema.parse({ body: 'x', mentions: [], parent: '' }).parent).toBeUndefined();
		expect(messageSchema.safeParse({ body: 'x', mentions: [], parent: 'nope' }).success).toBe(false);
	});

	it('accepts only the kinds people can create', () => {
		expect(channelSchema.safeParse({ kind: 'public', name: ' Town hall ', members: [] }).data?.name).toBe('Town hall');
		for (const kind of ['dm', 'department', 'onboarding', 'record'])
			expect(channelSchema.safeParse({ kind, name: 'x', members: [] }).success).toBe(false);
		expect(channelSchema.safeParse({ kind: 'group', name: 'x'.repeat(CHAT.name + 1), members: [] }).success).toBe(
			false
		);
	});

	it('ships off by default, behind its own module, with moderation for HR only', () => {
		expect(MODULES.chat.on).toBe(false);
		expect(NAV.find((n) => n.href === 'chat')?.module).toBe('chat');
		const grants = (key: string) => SYSTEM_ROLES.find((r) => r.key === key)?.grants.map(([p]) => p) ?? [];
		expect(grants('hr_admin')).toContain('chat.moderate');
		expect(grants('employee')).not.toContain('chat.moderate');
		expect(isRestricted('chat.export')).toBe(true);
		expect(SYSTEM_ROLES.filter((r) => r.grants.some(([p]) => p === 'chat.export')).map((r) => r.key)).toEqual([
			'owner'
		]);
	});

	it('runs record discussions on tickets, projects, candidates and expenses with the chat message rules', () => {
		expect(DISCUSSION_TYPES).toEqual(['ticket', 'project', 'candidate', 'expense']);
		expect(bodySchema.parse(' a\r\nb ')).toBe('a\nb');
		expect(bodySchema.safeParse('\u202e').success).toBe(false);
	});
});
