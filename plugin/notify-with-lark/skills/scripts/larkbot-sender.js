#!/usr/bin/env node

/**
 * Lark (Feishu) bot sender for Claude Code hooks.
 * Listens for AskUserQuestion, PermissionRequest, and Notification events.
 * Sends interactive card messages to Lark webhook.
 */

// Lark webhook URL loaded from environment variable
const LARK_WEBHOOK_URL = process.env.LARK_WEBHOOK_URL;

function extractProjectIdFromTranscriptPath(transcriptPath) {
    if (!transcriptPath) return null;
    // transcriptPath格式: ~/.claude/projects/{projectId}/{sessionId}.jsonl
    const parts = transcriptPath.split('/');
    const projectsIndex = parts.indexOf('projects');
    if (projectsIndex !== -1 && projectsIndex + 1 < parts.length) {
        return parts[projectsIndex + 1];
    }
    return null;
}

function buildSessionDashboardUrl(eventData) {
    const sessionId = eventData.session_id;
    const transcriptPath = eventData.transcript_path;
    const projectId = transcriptPath ? extractProjectIdFromTranscriptPath(transcriptPath) : null;

    if (projectId && sessionId) {
        // 使用session-dashboard的主页，通过URL参数自动选择会话
        const port = process.env.SESSION_DASHBOARD_PORT || '30080';
        return `http://localhost:${port}/?project=${encodeURIComponent(projectId)}&session=${encodeURIComponent(sessionId)}`;
    }
    // 如果无法构建URL，回退到Claude Code官网
    return 'https://claude.com/claude-code';
}

async function sendToLark(card) {
    try {
        if (!LARK_WEBHOOK_URL) {
            throw new Error('LARK_WEBHOOK_URL environment variable is not set');
        }
        const response = await fetch(LARK_WEBHOOK_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                msg_type: 'interactive',
                card: card
            })
        });

        const result = await response.json();
        if (result.code !== 0) {
            console.error(`Lark API 错误: ${JSON.stringify(result)}`);
            process.exit(1);
        }
        console.log(`通知已成功发送到 Lark。`);
    } catch (error) {
        console.error(`发送通知到 Lark 失败: ${error.message}`);
        process.exit(1);
    }
}

function buildAskUserQuestionCard(eventData) {
    // Check multiple possible locations for questions data
    const questions = eventData.tool_input?.questions ||
                     eventData.input?.questions ||
                     eventData.questions || [];

    // Build question text with options
    let questionText = '';
    questions.forEach((q, i) => {
        const questionNum = i + 1;
        const header = q.header ? `[${q.header}] ` : '';
        questionText += `**${questionNum}. ${header}${q.question || '未知问题'}**\n`;

        if (q.options && Array.isArray(q.options)) {
            q.options.forEach((option, j) => {
                const optionLetter = String.fromCharCode(65 + j); // A, B, C, D
                questionText += `  ${optionLetter}. **${option.label || '未标记'}**`;
                if (option.description) {
                    questionText += ` - ${option.description}`;
                }
                questionText += '\n';
            });
        }

        if (q.multiSelect === true) {
            questionText += '  *(允许多选)*\n';
        }
        questionText += '\n';
    });

    return {
        schema: '2.0',
        config: {
            update_multi: true,
            style: {
                text_size: {
                    normal_v2: {
                        default: 'normal',
                        pc: 'normal',
                        mobile: 'heading'
                    }
                }
            }
        },
        body: {
            direction: 'vertical',
            padding: '12px 12px 12px 12px',
            elements: [
                {
                    tag: 'markdown',
                    content: `**ClaudeCode 用户询问事件**\n\n**会话ID:** ${eventData.session_id || '未知'}\n\n**问题:**\n${questionText}`,
                    text_align: 'left',
                    text_size: 'normal_v2',
                    margin: '0px 0px 0px 0px'
                },
                {
                    tag: 'button',
                    text: {
                        tag: 'plain_text',
                        content: '📋 查看详情'
                    },
                    type: 'default',
                    width: 'default',
                    size: 'medium',
                    behaviors: [
                        {
                            type: 'open_url',
                            default_url: buildSessionDashboardUrl(eventData),
                            pc_url: '',
                            ios_url: '',
                            android_url: ''
                        }
                    ],
                    margin: '0px 0px 0px 0px'
                }
            ]
        },
        header: {
            title: {
                tag: 'plain_text',
                content: 'Claude Code - 用户询问'
            },
            subtitle: {
                tag: 'plain_text',
                content: '需要用户交互'
            },
            template: 'blue',
            padding: '12px 12px 12px 12px'
        }
    };
}

function buildPermissionRequestCard(eventData) {
    // Extract permission data from various possible locations
    const permission = eventData.permission || {};
    const tool = permission.tool || eventData.tool_name || '未知';
    // Use permission.prompt first, then tool_input.description, then default
    const toolInput = eventData.tool_input || {};
    const prompt = permission.prompt || toolInput.description || '未提供描述';
    const command = toolInput.command || '未指定命令';
    const description = toolInput.description || '未提供描述';
    const permissionSuggestions = eventData.permission_suggestions || [];

    // Build markdown content with formatted information
    let markdownContent = `**ClaudeCode 权限请求事件**\n\n`;
    markdownContent += `**会话ID:** ${eventData.session_id || '未知'}\n`;
    markdownContent += `**工具:** ${tool}\n`;

    // Only show prompt if it's different from description
    if (prompt !== description && prompt !== '未提供描述') {
        markdownContent += `**提示:** ${prompt}\n`;
    }

    markdownContent += `**命令:** \`${command}\`\n`;
    markdownContent += `**描述:** ${description}\n\n`;

    // Add permission suggestions if available
    if (permissionSuggestions.length > 0) {
        markdownContent += `**权限建议:**\n`;
        permissionSuggestions.forEach((suggestion, index) => {
            const suggestionNum = index + 1;
            markdownContent += `${suggestionNum}. **${suggestion.type || '未知'}**\n`;

            if (suggestion.directories && Array.isArray(suggestion.directories)) {
                if (suggestion.directories.length === 1) {
                    markdownContent += `   • **目录:** ${suggestion.directories[0]}\n`;
                } else {
                    markdownContent += `   • **目录列表:**\n`;
                    suggestion.directories.forEach(dir => {
                        markdownContent += `     ◦ ${dir}\n`;
                    });
                }
            }
            if (suggestion.mode) {
                markdownContent += `   • **模式:** ${suggestion.mode}\n`;
            }
            if (suggestion.destination) {
                markdownContent += `   • **目标:** ${suggestion.destination}\n`;
            }
            markdownContent += '\n';
        });
    }

    return {
        schema: '2.0',
        config: {
            update_multi: true,
            style: {
                text_size: {
                    normal_v2: {
                        default: 'normal',
                        pc: 'normal',
                        mobile: 'heading'
                    }
                }
            }
        },
        body: {
            direction: 'vertical',
            padding: '12px 12px 12px 12px',
            elements: [
                {
                    tag: 'markdown',
                    content: markdownContent,
                    text_align: 'left',
                    text_size: 'normal_v2',
                    margin: '0px 0px 0px 0px'
                },
                {
                    tag: 'button',
                    text: {
                        tag: 'plain_text',
                        content: '🔐 查看权限'
                    },
                    type: 'default',
                    width: 'default',
                    size: 'medium',
                    behaviors: [
                        {
                            type: 'open_url',
                            default_url: buildSessionDashboardUrl(eventData),
                            pc_url: '',
                            ios_url: '',
                            android_url: ''
                        }
                    ],
                    margin: '0px 0px 0px 0px'
                }
            ]
        },
        header: {
            title: {
                tag: 'plain_text',
                content: 'Claude Code - 权限请求'
            },
            subtitle: {
                tag: 'plain_text',
                content: '需要工具权限'
            },
            template: 'yellow',
            padding: '12px 12px 12px 12px'
        }
    };
}

function buildNotificationCard(eventData) {
    const notification = eventData.notification || {};
    const title = notification.title || '通知';
    const message = notification.message || '无消息';
    const level = notification.level || 'info';

    let template = 'blue';
    if (level === 'warning') template = 'yellow';
    if (level === 'error') template = 'red';
    if (level === 'success') template = 'green';

    return {
        schema: '2.0',
        config: {
            update_multi: true,
            style: {
                text_size: {
                    normal_v2: {
                        default: 'normal',
                        pc: 'normal',
                        mobile: 'heading'
                    }
                }
            }
        },
        body: {
            direction: 'vertical',
            padding: '12px 12px 12px 12px',
            elements: [
                {
                    tag: 'markdown',
                    content: `**ClaudeCode 通知事件**\n\n**会话ID:** ${eventData.session_id || '未知'}\n**标题:** ${title}\n**级别:** ${level}\n**消息:** ${message}`,
                    text_align: 'left',
                    text_size: 'normal_v2',
                    margin: '0px 0px 0px 0px'
                },
                {
                    tag: 'button',
                    text: {
                        tag: 'plain_text',
                        content: '📢 查看通知'
                    },
                    type: 'default',
                    width: 'default',
                    size: 'medium',
                    behaviors: [
                        {
                            type: 'open_url',
                            default_url: buildSessionDashboardUrl(eventData),
                            pc_url: '',
                            ios_url: '',
                            android_url: ''
                        }
                    ],
                    margin: '0px 0px 0px 0px'
                }
            ]
        },
        header: {
            title: {
                tag: 'plain_text',
                content: 'Claude Code - 通知'
            },
            subtitle: {
                tag: 'plain_text',
                content: level === 'error' ? '发生错误' : '系统通知'
            },
            template: template,
            padding: '12px 12px 12px 12px'
        }
    };
}

function parseInput() {
    return new Promise((resolve, reject) => {
        let input = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('readable', () => {
            const chunk = process.stdin.read();
            if (chunk !== null) {
                input += chunk;
            }
        });
        process.stdin.on('end', () => {
            try {
                if (!input.trim()) {
                    resolve({});
                } else {
                    resolve(JSON.parse(input));
                }
            } catch (error) {
                reject(new Error(`Failed to parse input as JSON: ${error.message}`));
            }
        });
    });
}

async function main() {
    try {
        const eventData = await parseInput();

        let eventName = eventData.hook_event_name || eventData.event || '未知';
        // If event is ToolCall, check tool_name
        if (eventName === 'ToolCall' && eventData.tool_name) {
            eventName = eventData.tool_name;
        }

        let card;
        console.error(`事件名称: ${eventName}`);
        switch (eventName) {
            case 'PreToolUse':
                console.log(`收到AskUserQuestion数据: ${JSON.stringify(eventData, null, 2)}`);
                card = buildAskUserQuestionCard(eventData);
                break;
            case 'PermissionRequest':
                if (eventData.tool_name !== 'AskUserQuestion') card = buildPermissionRequestCard(eventData);
                break;
            case 'Notification':
                console.log(`收到Notification数据: ${JSON.stringify(eventData, null, 2)}`);
                card = buildNotificationCard(eventData);
                break;
            default:
                console.error(`未处理的事件: ${eventName}`);
                process.exit(0); // Exit gracefully for unknown events
        }

        if (card) {
            if (process.env.DRY_RUN) {
                console.error('DRY_RUN: 卡片将被发送:', JSON.stringify(card, null, 2));
            } else {
                await sendToLark(card);
            }
        }

        process.exit(0);
    } catch (error) {
        console.error(`larkbot-sender 错误: ${error.message}`);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}