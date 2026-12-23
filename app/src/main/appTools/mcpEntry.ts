import { connectMcpStdio, MAX_MCP_LINE_BYTES } from '../knowledge/mcpStdio';
import { APP_SERVER } from '../../shared/appTools/tool';
import { createAppMcp } from './mcpServer';

createAppMcp()
  .then(mcp => connectMcpStdio(mcp, process.stdin, process.stdout, process.stderr, MAX_MCP_LINE_BYTES, APP_SERVER))
  .catch(() => {
    process.stderr.write('tellurion_app: unavailable\n');
    process.exitCode = 1;
  });
