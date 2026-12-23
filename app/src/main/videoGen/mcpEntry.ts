import { connectMcpStdio, MAX_MCP_LINE_BYTES } from '../knowledge/mcpStdio';
import { createHostMcp } from '../appTools/mcpServer';
import { VIDEO_SERVER, VIDEO_TOOLS, VIDEO_WAIT_MS, parseVideoAction } from '../../shared/videoGen/tool';

createHostMcp({
  server: VIDEO_SERVER, tools: VIDEO_TOOLS, accepts: (name, args) => parseVideoAction(name, args) !== null,
  timeoutMs: VIDEO_WAIT_MS + 15_000,
})
  .then(mcp => connectMcpStdio(mcp, process.stdin, process.stdout, process.stderr, MAX_MCP_LINE_BYTES, VIDEO_SERVER))
  .catch(() => {
    process.stderr.write('tellurion_video: unavailable\n');
    process.exitCode = 1;
  });
