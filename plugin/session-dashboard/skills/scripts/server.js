const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { exec, spawn } = require('child_process');
const os = require('os');

// ========== 配置优化 ==========
// 动态获取用户主目录，支持任意用户
const HOME_DIR = os.homedir();
const CLAUDE_DIR = process.env.CLAUDE_DIR || path.join(HOME_DIR, '.claude');
const PORT = process.env.PORT ? parseInt(process.env.PORT) : 30080;
const CACHE_DIR = path.join(__dirname, 'cache');

// 确保缓存目录存在
try {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
} catch (e) {
  console.warn('Warning: Could not create cache directory:', e.message);
}

// ========== API 缓存 ==========
const apiCache = new Map();
const CACHE_TTL = 30 * 1000; // 30 秒

function getCached(key, generator) {
  const cached = apiCache.get(key);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return cached.data;
  }
  const data = generator();
  apiCache.set(key, { data, time: Date.now() });
  return data;
}

function clearCache() {
  apiCache.clear();
}

// ========== MIME 类型 ==========
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

// ========== 基础工具函数 ==========
function sendJSON(res, data) {
  res.writeHead(200, { 
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(data));
}

function sendError(res, code, message) {
  res.writeHead(code, { 
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify({ error: message }));
}

// ========== 路径编码/解码工具 ==========
function encodeProjectPath(fullPath) {
  return fullPath.replace(/\//g, '-');
}

function decodeProjectPath(dirName) {
  return '/' + dirName.replace(/-/g, '/');
}

// ========== 项目列表 (优化版) ==========
function listProjects() {
  const projectsDir = path.join(CLAUDE_DIR, 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  const projects = [];
  const entries = fs.readdirSync(projectsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const projectPath = path.join(projectsDir, entry.name);
      const files = fs.readdirSync(projectPath).filter(f => f.endsWith('.jsonl'));

      // 尝试从第一个会话文件获取实际项目路径
      let projectPathOriginal = decodeProjectPath(entry.name); // 默认回退
      let projectName = path.basename(projectPathOriginal);

      if (files.length > 0) {
        try {
          // 按文件名排序，取第一个文件（最早的）
          const sortedFiles = files.sort();
          const firstFile = sortedFiles[0];
          const sessionId = firstFile.replace('.jsonl', '');
          const filePath = path.join(projectPath, firstFile);

          // 尝试读取文件内容获取 cwd
          const content = fs.readFileSync(filePath, 'utf-8');
          const lines = content.split('\n').filter(l => l.trim());
          // 搜索前20行或直到找到cwd字段
          const searchLimit = Math.min(lines.length, 20);
          for (let i = 0; i < searchLimit; i++) {
            try {
              const jsonEntry = JSON.parse(lines[i]);
              if (jsonEntry.cwd && fs.existsSync(jsonEntry.cwd)) {
                projectPathOriginal = jsonEntry.cwd;
                projectName = path.basename(jsonEntry.cwd);
                break;
              }
            } catch (e) {}
          }
        } catch (e) {
          // 如果读取失败，保持默认值
          console.warn(`Failed to read project path for ${entry.name}:`, e.message);
        }
      }

      // 优化：只读取文件统计信息，而不是全部内容
      let lastUpdateTime = null;
      if (files.length > 0) {
        try {
          // 按文件名排序，取最后一个（通常是最新的）
          const sortedFiles = files.sort();
          const latestFile = sortedFiles[sortedFiles.length - 1];
          const filePath = path.join(projectPath, latestFile);
          const stats = fs.statSync(filePath);
          lastUpdateTime = stats.mtime.toISOString();
        } catch (e) {
          // 如果文件统计失败，尝试从内容读取
          for (const file of files.slice(-3)) {
            try {
              const filePath = path.join(projectPath, file);
              const content = fs.readFileSync(filePath, 'utf-8');
              const lines = content.split('\n').filter(l => l.trim());
              for (const line of lines.slice(-5)) {
                try {
                  const jsonEntry = JSON.parse(line);
                  if (jsonEntry.timestamp && (!lastUpdateTime || jsonEntry.timestamp > lastUpdateTime)) {
                    lastUpdateTime = jsonEntry.timestamp;
                  }
                } catch (e) {}
              }
            } catch (e) {}
          }
        }
      }

      projects.push({
        id: entry.name,
        name: projectName,
        fullPath: projectPathOriginal,
        sessionCount: files.length,
        // 延迟加载 sessions 列表，减少初始响应大小
        updateTime: lastUpdateTime
      });
    }
  }

  return projects.sort((a, b) => {
    const timeA = a.updateTime ? new Date(a.updateTime).getTime() : 0;
    const timeB = b.updateTime ? new Date(b.updateTime).getTime() : 0;
    return timeB - timeA;
  });
}

// ========== 运行会话检测 (优化版) ==========
function getRunningSessions() {
  const sessionsDir = path.join(CLAUDE_DIR, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];

  const runningSessions = [];
  const files = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json'));

  for (const file of files) {
    try {
      const filePath = path.join(sessionsDir, file);
      const content = fs.readFileSync(filePath, 'utf-8');
      const sessionInfo = JSON.parse(content);

      const { pid, sessionId, cwd, startedAt } = sessionInfo;
      if (!pid || !sessionId) continue;

      // 检查进程是否仍在运行
      let isRunning = false;
      try {
        // 方法1: 使用 process.kill 发送信号 0 检查进程是否存在
        process.kill(pid, 0);
        isRunning = true;
      } catch (err) {
        if (err.code === 'ESRCH') {
          // 进程不存在
          isRunning = false;
          // 删除过期的 session 文件
          try {
            fs.unlinkSync(filePath);
            console.log(`Removed stale session file: ${filePath}`);
          } catch (unlinkErr) {
            // 忽略删除错误
          }
        } else {
          // 权限问题或其他错误，尝试使用系统命令检查
          isRunning = checkProcessWithCommand(pid);
        }
      }

      if (isRunning) {
        // 计算项目信息
        let projectId = 'unknown';
        let projectName = 'Unknown';
        let projectPath = cwd;

        if (cwd && fs.existsSync(cwd)) {
          try {
            // 将项目路径编码为项目ID
            projectId = encodeProjectPath(cwd);
            projectName = path.basename(cwd);
            projectPath = cwd;
          } catch (e) {
            console.warn(`Error processing project path ${cwd}:`, e.message);
          }
        }

        // 获取会话摘要信息
        let summary = null;
        if (projectId !== 'unknown') {
          try {
            summary = getSessionSummary(projectId, sessionId);
          } catch (e) {
            // 忽略摘要获取错误
            console.warn(`Failed to get summary for session ${sessionId}:`, e.message);
          }
        }

        const sessionData = {
          sessionId,
          pid,
          cwd: projectPath,
          startedAt: startedAt || null,
          projectId,
          projectName,
          // 为前端提供兼容字段
          startTime: startedAt || null,
          firstMessage: 'Running session',
          toolCount: 0,
          // 保留原始会话文件信息
          sessionFile: file
        };

        // 合并摘要信息
        if (summary) {
          sessionData.firstMessage = summary.firstMessage;
          sessionData.toolCount = summary.toolCount;
          sessionData.assistantCount = summary.assistantCount;
          sessionData.startTime = summary.startTime;
          sessionData.endTime = summary.endTime;
          sessionData.hasStopEvent = summary.hasStopEvent;
        }

        runningSessions.push(sessionData);
      }
    } catch (e) {
      // 跳过解析错误的文件
      console.warn(`Error reading session file ${file}:`, e.message);
    }
  }

  // 按开始时间排序（最新的在前）
  return runningSessions.sort((a, b) => {
    const timeA = a.startedAt ? new Date(a.startedAt).getTime() : 0;
    const timeB = b.startedAt ? new Date(b.startedAt).getTime() : 0;
    return timeB - timeA;
  });
}

// 使用系统命令检查进程是否存在（备选方法）
function checkProcessWithCommand(pid) {
  const platform = os.platform();
  try {
    if (platform === 'win32') {
      // Windows: 使用 tasklist
      const { execSync } = require('child_process');
      const output = execSync(`tasklist /FI "PID eq ${pid}"`, { encoding: 'utf-8' });
      return output.includes(`${pid}`);
    } else {
      // Unix-like: 使用 ps
      const { execSync } = require('child_process');
      execSync(`ps -p ${pid}`, { stdio: 'ignore' });
      return true;
    }
  } catch (e) {
    return false;
  }
}

// ========== 会话消息解析 ==========
function getSessionMessages(projectId, sessionId) {
  const jsonlPath = path.join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  if (!fs.existsSync(jsonlPath)) {
    return null;
  }
  
  const content = fs.readFileSync(jsonlPath, 'utf-8');
  const lines = content.split('\n').filter(l => l.trim());
  const messages = [];
  let lastTimestamp = null;
  
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      
      // 标准化类型名称
      let messageType = entry.type;
      if (messageType === 'tool_use') messageType = 'tool-use';
      if (messageType === 'tool_result') messageType = 'tool-result';
      
      const message = {
        uuid: entry.uuid,
        type: messageType,
        timestamp: entry.timestamp,
      };
      
      if (entry.type === 'user' && entry.message) {
        message.role = entry.message.role;
        message.content = extractContent(entry.message.content);
        if (entry.message.content && Array.isArray(entry.message.content)) {
          const toolResults = entry.message.content.filter(c => c.type === 'tool_result');
          if (toolResults.length > 0) {
            message.toolResults = toolResults.map(result => ({
              tool_use_id: result.tool_use_id,
              content: result.content
            }));
          }
        }
      } else if (entry.type === 'assistant' && entry.message) {
        message.role = entry.message.role;
        message.model = entry.message.model;
        message.usage = entry.message.usage;
        message.content = extractContent(entry.message.content);
        
        if (entry.message.content && Array.isArray(entry.message.content)) {
          const thinking = entry.message.content.find(c => c.type === 'thinking');
          if (thinking && thinking.thinking) {
            message.thinking = thinking.thinking;
          }
          const askUserQuestion = entry.message.content.find(c => c.type === 'tool_use' && c.name === 'AskUserQuestion');
          if (askUserQuestion && askUserQuestion.input && askUserQuestion.input.questions) {
            message.questions = askUserQuestion.input.questions;
          }
          const toolUses = entry.message.content.filter(c => c.type === 'tool_use' && c.name !== 'AskUserQuestion');
          if (toolUses.length > 0) {
            message.tools = toolUses.map(tool => ({
              id: tool.id,
              name: tool.name,
              input: tool.input
            }));
          }
        }
      } else if (entry.type === 'thinking') {
        if (entry.thinking) {
          message.thinking = entry.thinking;
        }
      } else if (entry.type === 'tool_use') {
        message.id = entry.id;
        message.name = entry.name;
        message.input = entry.input;
      } else if (entry.type === 'tool_result') {
        message.tool_use_id = entry.tool_use_id;
        message.content = entry.content;
      } else if (entry.type === 'progress' || entry.type === 'hook_progress') {
        message.data = entry.data;
        if (entry.data && entry.data.command) {
          const cmd = entry.data.command.toLowerCase();
          if (cmd.includes('skill')) {
            message.hasCommand = true;
          }
        }
      }
      
      if (entry.timestamp) {
        lastTimestamp = entry.timestamp;
      }
      
      messages.push(message);
    } catch (e) {
      // 跳过解析错误的行
    }
  }
  
  return {
    sessionId,
    filePath: jsonlPath,
    messageCount: messages.length,
    lastTimestamp,
    messages
  };
}

function extractContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => {
      if (c.type === 'text') return c.text || '';
      if (c.type === 'tool-use' || c.type === 'tool_use') return '';
      if (c.type === 'tool-result' || c.type === 'tool_result') return '';
      return '';
    }).join('');
  }
  return '';
}

// ========== 缓存管理 ==========
function getSessionCache(sessionId) {
  const cacheFile = path.join(CACHE_DIR, `claude_${sessionId}.json`);
  console.log(`Loading cache for session ${sessionId} from ${cacheFile}`);
  if (!fs.existsSync(cacheFile)) {
    return null;
  }
  try {
    const content = fs.readFileSync(cacheFile, 'utf-8');
    return JSON.parse(content);
  } catch (e) {
    return null;
  }
}

// ========== 项目路径获取 ==========
function getProjectPath(projectId, sessionId) {
  const jsonlPath = path.join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  
  if (fs.existsSync(jsonlPath)) {
    try {
      const content = fs.readFileSync(jsonlPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());
      // 搜索前20行或直到找到cwd字段
      const searchLimit = Math.min(lines.length, 20);
      for (let i = 0; i < searchLimit; i++) {
        try {
          const entry = JSON.parse(lines[i]);
          if (entry.cwd && fs.existsSync(entry.cwd)) {
            return entry.cwd;
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  
  return decodeProjectPath(projectId);
}

// ========== 会话摘要 ==========
function getSessionSummary(projectId, sessionId) {
  const jsonlPath = path.join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  
  if (!fs.existsSync(jsonlPath)) {
    return null;
  }
  
  const content = fs.readFileSync(jsonlPath, 'utf-8');
  const lines = content.split('\n').filter(l => l.trim());
  
  let firstUserMessage = null;
  let toolCount = 0;
  let assistantCount = 0;
  let startTime = null;
  let endTime = null;
  let hasStopEvent = false;
  
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      
      if (!startTime && entry.timestamp) {
        startTime = entry.timestamp;
      }
      if (entry.timestamp) {
        endTime = entry.timestamp;
      }
      
      if (entry.type === 'hook_progress' && entry.data?.hookEvent === 'Stop') {
        hasStopEvent = true;
      }
      
      if (entry.type === 'user' && entry.message?.content) {
        if (!firstUserMessage) {
          const text = extractContent(entry.message.content);
          if (text) firstUserMessage = text;
        }
      } else if (entry.type === 'tool-use') {
        toolCount++;
      } else if (entry.type === 'assistant') {
        assistantCount++;
      }
    } catch (e) {
      // skip
    }
  }
  
  return {
    sessionId,
    firstMessage: firstUserMessage || '新会话',
    toolCount,
    assistantCount,
    startTime,
    endTime,
    hasStopEvent
  };
}

// ========== 静态文件服务 (优化版) ==========
function serveStaticFile(res, filePath, mimeType) {
  const isHtml = mimeType.includes('text/html');
  
  // 获取文件统计信息
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch (e) {
    sendError(res, 404, 'File not found');
    return;
  }
  
  // 设置缓存头
  res.writeHead(200, {
    'Content-Type': mimeType,
    'Cache-Control': isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=86400',
    'ETag': `"${stats.mtimeMs}-${stats.size}"`,
    'Last-Modified': stats.mtime.toUTCString()
  });
  
  // 使用流式读取（非阻塞）
  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
  stream.on('error', () => {
    sendError(res, 500, 'File read error');
  });
}

// ========== HTTP 服务器 ==========
const server = http.createServer((req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  
  const url = new URL(req.url, `http://localhost:${PORT}`);
  
  // ========== API Routes ==========
  
  // 健康检查接口
  if (url.pathname === '/api/health') {
    sendJSON(res, {
      status: 'ok',
      config: {
        HOME_DIR,
        CLAUDE_DIR,
        PORT,
        platform: os.platform(),
        arch: os.arch()
      },
      paths: {
        claudeDirExists: fs.existsSync(CLAUDE_DIR),
        projectsDirExists: fs.existsSync(path.join(CLAUDE_DIR, 'projects')),
        sessionEnvDirExists: fs.existsSync(path.join(CLAUDE_DIR, 'session-env')),
        cacheDirExists: fs.existsSync(CACHE_DIR)
      },
      timestamp: new Date().toISOString()
    });
    return;
  }
  
  // 获取项目列表（带缓存）
  if (url.pathname === '/api/projects') {
    const projects = getCached('projects', listProjects);
    sendJSON(res, projects);
    return;
  }
  
  // 获取运行中的会话
  if (url.pathname === '/api/running') {
    const running = getRunningSessions();
    sendJSON(res, { running });
    return;
  }
  
  // 获取项目下的所有会话
  if (url.pathname === '/api/sessions' && url.searchParams.has('project')) {
    const projectId = url.searchParams.get('project');
    const runningSessionsData = getRunningSessions();
    const runningSessionIds = new Set(runningSessionsData.map(s => s.sessionId));
    const projects = listProjects(); // 不使用缓存，确保获取最新 sessions 列表
    const project = projects.find(p => p.id === projectId);

    if (!project) {
      sendError(res, 404, 'Project not found');
      return;
    }

    // 获取 sessions 列表（延迟加载）
    const projectPath = path.join(CLAUDE_DIR, 'projects', projectId);
    const files = fs.readdirSync(projectPath).filter(f => f.endsWith('.jsonl'));
    const sessions = files.map(sessionFile => {
      const sessionId = sessionFile.replace('.jsonl', '');
      const summary = getSessionSummary(projectId, sessionId);
      const isInSessionEnv = runningSessionIds.has(sessionId);

      // 调试信息
      // console.log('session summary: ', summary);
      // console.log('summary.hasStopEvent: ', summary.hasStopEvent);
      // console.log('isInSessionEnv: ', isInSessionEnv);

      let isActuallyRunning = isInSessionEnv && !summary.hasStopEvent;
      
      return {
        sessionId,
        ...summary,
        isRunning: isActuallyRunning
      };
    }).sort((a, b) => {
      return new Date(b.startTime || 0) - new Date(a.startTime || 0);
    });
    
    sendJSON(res, sessions);
    return;
  }
  
  // 获取会话详情
  if (url.pathname === '/api/session' && url.searchParams.has('project') && url.searchParams.has('session')) {
    const projectId = url.searchParams.get('project');
    const sessionId = url.searchParams.get('session');
    const data = getSessionMessages(projectId, sessionId);
    if (!data) {
      sendError(res, 404, 'Session not found');
      return;
    }
    sendJSON(res, data);
    return;
  }
  
  // Resume session
  if (url.pathname === '/api/resume' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { projectId, sessionId } = JSON.parse(body);
        if (!projectId || !sessionId) {
          sendError(res, 400, 'Missing projectId or sessionId');
          return;
        }
        
        const projectPath = getProjectPath(projectId, sessionId);
        const command = `cd "${projectPath}" && claude --resume ${sessionId}`;
        
        const itermScript = `
          tell application "iTerm2"
            activate
            tell current window
              create tab with default profile
              tell current session
                write text "${command.replace(/"/g, '\\"')}"
              end tell
            end tell
          end tell
        `;
        const terminalScript = `tell application "Terminal" to do script "${command.replace(/"/g, '\\"')}"`;
        
        exec(`osascript -e '${itermScript.replace(/'/g, "'\\''")}'`, (error, stdout, stderr) => {
          if (error) {
            console.log('iTerm2 not available, falling back to Terminal:', error.message);
            exec(`osascript -e '${terminalScript}'`, (termError, termStdout, termStderr) => {
              if (termError) {
                console.error('Resume error:', termError);
                sendError(res, 500, `Failed to start terminal: ${termError.message}`);
                return;
              }
              sendJSON(res, { success: true, message: 'Terminal started', command, terminal: 'Terminal' });
            });
            return;
          }
          sendJSON(res, { success: true, message: 'iTerm2 started', command, terminal: 'iTerm2' });
        });
      } catch (e) {
        sendError(res, 400, 'Invalid JSON body');
      }
    });
    return;
  }
  
  // Fork session
  if (url.pathname === '/api/fork' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { projectId, sessionId } = JSON.parse(body);
        if (!projectId || !sessionId) {
          sendError(res, 400, 'Missing projectId or sessionId');
          return;
        }
        
        const projectPath = getProjectPath(projectId, sessionId);
        const command = `cd "${projectPath}" && claude --resume ${sessionId} --fork-session`;
        
        const itermScript = `
          tell application "iTerm2"
            activate
            tell current window
              create tab with default profile
              tell current session
                write text "${command.replace(/"/g, '\\"')}"
              end tell
            end tell
          end tell
        `;
        const terminalScript = `tell application "Terminal" to do script "${command.replace(/"/g, '\\"')}"`;
        
        exec(`osascript -e '${itermScript.replace(/'/g, "'\\''")}'`, (error, stdout, stderr) => {
          if (error) {
            console.log('iTerm2 not available, falling back to Terminal:', error.message);
            exec(`osascript -e '${terminalScript}'`, (termError, termStdout, termStderr) => {
              if (termError) {
                console.error('Fork error:', termError);
                sendError(res, 500, `Failed to start terminal: ${termError.message}`);
                return;
              }
              sendJSON(res, { success: true, message: 'Terminal started', command, terminal: 'Terminal' });
            });
            return;
          }
          sendJSON(res, { success: true, message: 'iTerm2 started', command, terminal: 'iTerm2' });
        });
      } catch (e) {
        sendError(res, 400, 'Invalid JSON body');
      }
    });
    return;
  }
  
  // Activate session
  if (url.pathname === '/api/activate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { sessionId } = JSON.parse(body);
        if (!sessionId) {
          sendError(res, 400, 'Missing sessionId');
          return;
        }
        
        const cacheData = getSessionCache(sessionId);
        if (!cacheData || !cacheData.iterm_session_id) {
          sendError(res, 404, 'Session cache not found. The session may not have iTerm mapping.');
          return;
        }
        
        const itermSessionId = cacheData.iterm_session_id;
        const activateScript = path.join(__dirname, 'utils', 'active_shell.py');
        const pythonenv = path.join(__dirname, 'venv', 'bin', 'python3');

        console.log(`${pythonenv} "${activateScript}" "${itermSessionId}"`)
        
        exec(`${pythonenv} "${activateScript}" "${itermSessionId}"`, (error, stdout, stderr) => {
          if (error) {
            console.error('Activate error:', error);
            sendError(res, 500, `Failed to activate iTerm: ${error.message}`);
            return;
          }
          sendJSON(res, { success: true, message: 'iTerm activated', itermSessionId, output: stdout.trim() });
        });
      } catch (e) {
        sendError(res, 400, 'Invalid JSON body');
      }
    });
    return;
  }
  
  // ========== 静态文件服务 ==========
  const staticPath = path.join(__dirname, 'public');
  let filePath = path.join(staticPath, url.pathname === '/' ? 'index.html' : url.pathname);
  
  // Security: prevent directory traversal
  if (!filePath.startsWith(staticPath)) {
    sendError(res, 403, 'Forbidden');
    return;
  }
  
  const ext = path.extname(filePath);
  const mimeType = MIME_TYPES[ext] || 'application/octet-stream';
  
  if (fs.existsSync(filePath)) {
    serveStaticFile(res, filePath, mimeType);
  } else {
    sendError(res, 404, 'Not found');
  }
});

server.listen(PORT, () => {
  console.log(`\n========================================`);
  console.log(`Claude Code Session Dashboard`);
  console.log(`========================================`);
  console.log(`URL: http://localhost:${PORT}`);
  console.log(`Claude Directory: ${CLAUDE_DIR}`);
  console.log(`Home Directory: ${HOME_DIR}`);
  console.log(`Platform: ${os.platform()} ${os.arch()}`);
  console.log(`Cache Directory: ${CACHE_DIR}`);
  console.log(`========================================\n`);
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n错误：端口 ${PORT} 已被占用。`);
    console.error(`请检查是否有其他进程正在使用端口 ${PORT}。`);
    console.error(`解决方案：`);
    console.error(`1. 终止占用端口的进程：lsof -ti:${PORT} | xargs kill -9`);
    console.error(`2. 或者修改环境变量 PORT 使用其他端口：PORT=30081 node server.js`);
    console.error(`3. 或者等待端口释放后重试。\n`);
    process.exit(1);
  } else {
    console.error('服务器启动错误:', err);
    process.exit(1);
  }
});