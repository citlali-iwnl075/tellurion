import { connectMcpStdio, MAX_MCP_LINE_BYTES } from '../knowledge/mcpStdio';
import { createHostMcp } from '../appTools/mcpServer';
import { MAIL_SERVER, MAIL_TOOLS, parseMailAction } from '../../shared/mailCalendar/tool';

createHostMcp({
  server: MAIL_SERVER, tools: MAIL_TOOLS, accepts: (name, args) => parseMailAction(name, args) !== null,
  timeoutMs: 55_000,
})
  .then((mcp) => connectMcpStdio(mcp, process.stdin, process.stdout, process.stderr, MAX_MCP_LINE_BYTES, MAIL_SERVER))
  .catch(() => {
    process.stderr.write('tellurion_mail: unavailable\n');
    process.exitCode = 1;
  });
