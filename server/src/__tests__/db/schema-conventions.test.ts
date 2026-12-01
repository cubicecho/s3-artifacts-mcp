import * as dbSchema from '@cubicecho/s3-artifacts-mcp-db/schema';
import { checkSchemaConventions } from '@cubicecho/server-kit/testing';

checkSchemaConventions(dbSchema);
