import { testEnv } from '../env';

export const WALK_PORT = 4176;
export const WALK_URL = `http://localhost:${WALK_PORT}`;
export const WALK_PORTAL_PORT = 4177;
export const WALK_PORTAL_URL = `http://localhost:${WALK_PORTAL_PORT}`;

export const walkEnv = testEnv('hrms_walk', {
	PORT: String(WALK_PORT),
	ORIGIN: WALK_URL,
	APP_URL: WALK_URL,
	LICENCE_PORTAL_URL: WALK_PORTAL_URL,
	PORTAL_URL: WALK_PORTAL_URL,
	NODE_ENV: 'development',
	RL_LOGIN_PER_IP_PER_MIN: '1000',
	RL_LOGIN_PER_EMAIL_IP_15MIN: '1000'
});
