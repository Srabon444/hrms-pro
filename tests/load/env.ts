import { testEnv } from '../env';

export const LOAD_PORT = 4180;
export const LOAD_URL = `http://localhost:${LOAD_PORT}`;

export const loadEnv = testEnv('hrms_load', {
	PORT: String(LOAD_PORT),
	ORIGIN: LOAD_URL,
	APP_URL: LOAD_URL,
	NODE_ENV: 'development',
	LOG_LEVEL: 'warn',
	RL_LOGIN_PER_IP_PER_MIN: '1000000',
	RL_LOGIN_PER_EMAIL_IP_15MIN: '1000000',
	RL_MUTATIONS_PER_USER_MIN: '1000000',
	RL_DOWNLOADS_PER_USER_MIN: '1000000',
	RL_SEARCH_PER_USER_MIN: '1000000',
	RL_ICAL_PER_TOKEN_HOUR: '1000000'
});
