#!/usr/bin/env node
// What an agent starts to talk to LaunchBox over MCP. See mcp/server.mjs.
import { serve } from '../mcp/server.mjs';

await serve();
