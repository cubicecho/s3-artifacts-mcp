import { resolve } from 'node:path';
import { checkPostgresVersion } from '@cubicecho/server-kit/testing';

checkPostgresVersion({ root: resolve(import.meta.dirname, '../../../..') });
