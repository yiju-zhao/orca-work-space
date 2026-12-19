import { assert, describe, test } from 'orca/testing'
import {
  cleanUserPromptText,
  detectGroupTranscript,
  extractMentionsFromText,
  extractUrlsFromText,
  parseTranscriptMessages
} from './mention-extractor'

describe('transcript parsing (Antigravity, Claude Code, Codex)', () => {
  test('parses Antigravity JSONL while stripping metadata/system noise, thinking, tool_calls, and GENERIC outputs', () => {
    const jsonl = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-17T20:00:00Z',
        content: [
          '<USER_REQUEST>',
          '[Orca: your live work now: /Users/alice/.orca/internal/ignored.md]',
          'Please inspect [plan.md](file:///Users/alice/work/plan.md#L10-L25) and /Users/alice/work/chart.png.',
          '</USER_REQUEST>',
          '<ADDITIONAL_METADATA>The current local time is: 2026-12-17 /Users/alice/should-not-appear.txt</ADDITIONAL_METADATA>',
          '<USER_SETTINGS_CHANGE>Model changed /Users/alice/also-ignored.json</USER_SETTINGS_CHANGE>'
        ].join('\n')
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T20:01:00Z',
        thinking: 'Secret thinking referencing /Users/alice/work/thinking-only.ts',
        tool_calls: [{ name: 'read_file', args: { Path: '/Users/alice/work/tool-only.py' } }],
        content: 'Updated `src/app.ts` and see [report.html](file:///Users/alice/work/report.html).'
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-12-17T20:01:05Z',
        content: 'ls output: /Users/alice/work/from-tool-output.md'
      })
    ].join('\n')

    const msgs = parseTranscriptMessages(jsonl)
    assert.equal(msgs.length, 2)
    assert.equal(msgs[0].role, 'user')
    assert.equal(msgs[0].text.includes('should-not-appear.txt'), false)
    assert.equal(msgs[0].text.includes('also-ignored.json'), false)
    assert.equal(msgs[0].text.includes('ignored.md'), false)
    assert.ok(msgs[0].text.includes('plan.md'))

    assert.equal(msgs[1].role, 'assistant')
    assert.equal(msgs[1].text.includes('thinking-only.ts'), false)
    assert.equal(msgs[1].text.includes('tool-only.py'), false)
    assert.ok(msgs[1].text.includes('report.html'))
  })

  test('parses Claude Code and Codex JSONL text blocks while skipping thinking and tool results', () => {
    const claudeJsonl = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-17T21:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Check /Users/alice/proj/spec.md please.' },
            { type: 'tool_result', content: '/Users/alice/proj/tool-output.log' }
          ]
        }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-17T21:01:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '/Users/alice/proj/thought.md' },
            { type: 'tool_use', name: 'Read', input: { path: '/Users/alice/proj/tool.ts' } },
            { type: 'text', text: 'Reviewed /Users/alice/proj/result.json.' }
          ]
        }
      })
    ].join('\n')

    const claudeMsgs = parseTranscriptMessages(claudeJsonl)
    assert.equal(claudeMsgs.length, 2)
    assert.equal(claudeMsgs[0].text, 'Check /Users/alice/proj/spec.md please.')
    assert.equal(claudeMsgs[1].text, 'Reviewed /Users/alice/proj/result.json.')

    const codexJsonl = [
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-17T22:00:00Z',
        payload: { type: 'user_message', message: 'Open ~/docs/design.md' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-17T22:01:00Z',
        payload: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '/Users/alice/skip-reasoning.md' },
            { type: 'output_text', text: 'Saved /Users/alice/docs/summary.md' }
          ]
        }
      })
    ].join('\n')

    const codexMsgs = parseTranscriptMessages(codexJsonl)
    assert.equal(codexMsgs.length, 2)
    assert.equal(codexMsgs[0].role, 'user')
    assert.equal(codexMsgs[1].text, 'Saved /Users/alice/docs/summary.md')
  })

  test('cleanUserPromptText strips worker preamble up to === TASK ===', () => {
    const raw =
      '<USER_REQUEST>You are working inside Orca, a multi-agent IDE.\n--body /tmp/ignore.md\n=== TASK ===\nFix /Users/alice/app/main.ts</USER_REQUEST>'
    const cleaned = cleanUserPromptText(raw)
    assert.equal(cleaned.includes('/tmp/ignore.md'), false)
    assert.ok(cleaned.includes('/Users/alice/app/main.ts'))
  })
})

describe('group transcript detection and mention extraction', () => {
  test('matches shared group chats with speaker attribution and rejects private home references', () => {
    const groupTranscript =
      'You are responding in the shared group "Group | design-review" as "Project | Design Bot". Please summarize results.'
    const det = detectGroupTranscript(groupTranscript, 'design-review')
    assert.deepEqual(det, { matched: true, botSpeaker: 'Project | Design Bot' })

    // Private Home chat merely mentioning the group name in prose must NOT match!
    const privateHome =
      'Yesterday in "Group | design-review" we discussed latency benchmarks and wrote notes.'
    assert.deepEqual(detectGroupTranscript(privateHome, 'design-review'), {
      matched: false,
      botSpeaker: null
    })
  })

  test('extracts file:// links with line ranges, absolute/tilde paths, existing relative paths, and filters noise', () => {
    const existing = new Set(['/Users/alice/repo/src/worker.ts', '/Users/alice/repo/docs/plan.md'])
    const text = [
      'See [worker.ts](file:///Users/alice/repo/src/worker.ts#L12-L34) and [my doc](file:///Users/alice/repo/my%20notes.md).',
      'Also check ~/notes/todo.md and /Users/alice/data/metrics.csv.',
      'Relative hits: `src/worker.ts` and [plan](docs/plan.md#L5) and fake `v0.1.0` and `missing/file.ts`.',
      'Noise to ignore: /Applications/Orca.app/Contents/Resources/app.js, /Users/alice/.system_generated/logs/out.txt, file:///path/to/example.md, https://example.com/a.png.',
      '```ts',
      'const absInCode = "/Users/alice/inside-code-block.ts"',
      'const relInCode = `src/worker.ts`',
      '```'
    ].join('\n')

    const mentions = extractMentionsFromText(text, {
      workspacePath: '/Users/alice/repo',
      homeDir: '/Users/alice',
      fileExistsSync: (p) => existing.has(p)
    })

    const byPath = new Map(mentions.map((m) => [m.absPath, m]))
    assert.equal(byPath.get('/Users/alice/repo/src/worker.ts')?.lineStart, 12)
    assert.equal(byPath.get('/Users/alice/repo/src/worker.ts')?.lineEnd, 34)
    assert.ok(byPath.has('/Users/alice/repo/my notes.md'))
    assert.ok(byPath.has('/Users/alice/notes/todo.md'))
    assert.ok(byPath.has('/Users/alice/data/metrics.csv'))
    assert.equal(byPath.get('/Users/alice/repo/docs/plan.md')?.lineStart, 5)
    // Absolute paths inside fenced code blocks ARE kept!
    assert.ok(byPath.has('/Users/alice/inside-code-block.ts'))

    // Non-existent relative paths, version strings, and noise paths excluded
    assert.equal(byPath.has('/Users/alice/repo/v0.1.0'), false)
    assert.equal(byPath.has('/Users/alice/repo/missing/file.ts'), false)
    assert.equal(byPath.has('/Applications/Orca.app/Contents/Resources/app.js'), false)
    assert.equal(byPath.has('/Users/alice/.system_generated/logs/out.txt'), false)
    assert.equal(byPath.has('/path/to/example.md'), false)
  })

  test('handles CJK punctuation boundaries, quoted paths with spaces, and explicit file:// links of any extension', () => {
    const text = [
      '请查看（/Users/alice/work/a.md）和路径：/Users/alice/work/b.png，以及~/work/c.drawio。',
      '另见「/Users/alice/work/d.dbml」与查看/Users/alice/work/e.zip！',
      '带空格路径：`/Users/alice/Library/Application Support/orca/shot.png` 和 "/Users/alice/Google Drive/final report.docx"',
      '自定义后缀链接：[diagram](file:///Users/alice/work/erd.customext) 与裸链 file:///Users/alice/work/%E6%8A%A5%E5%91%8A.pptx#L3',
      '```',
      '/Users/alice/work/in-plain-fence.md',
      '`docs/only-relative-in-fence.md`',
      '```'
    ].join('\n')

    const existing = new Set(['/Users/alice/repo/docs/only-relative-in-fence.md'])
    const mentions = extractMentionsFromText(text, {
      workspacePath: '/Users/alice/repo',
      homeDir: '/Users/alice',
      fileExistsSync: (p) => existing.has(p)
    })

    const byPath = new Map(mentions.map((m) => [m.absPath, m]))
    assert.ok(byPath.has('/Users/alice/work/a.md'))
    assert.ok(byPath.has('/Users/alice/work/b.png'))
    assert.ok(byPath.has('/Users/alice/work/c.drawio'))
    assert.ok(byPath.has('/Users/alice/work/d.dbml'))
    assert.ok(byPath.has('/Users/alice/work/e.zip'))
    assert.ok(byPath.has('/Users/alice/Library/Application Support/orca/shot.png'))
    assert.ok(byPath.has('/Users/alice/Google Drive/final report.docx'))
    assert.ok(byPath.has('/Users/alice/work/erd.customext'))
    assert.equal(byPath.get('/Users/alice/work/报告.pptx')?.lineStart, 3)
    assert.ok(byPath.has('/Users/alice/work/in-plain-fence.md'))
    // Loose relative backtick inside fenced code block remains excluded
    assert.equal(byPath.has('/Users/alice/repo/docs/only-relative-in-fence.md'), false)
    // Ensure no explicit undefined keys are present on ExtractedMention objects
    for (const m of mentions) {
      assert.equal('lineStart' in m && m.lineStart === undefined, false)
      assert.equal('lineEnd' in m && m.lineEnd === undefined, false)
    }
  })

  test('extracts Antigravity attachments & write tool_calls, Claude Write/Edit tool_use, and Codex apply_patch while ignoring read/exec tools', () => {
    const agJsonl = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-18T01:00:00Z',
        content: 'Please check attached files',
        attachments: [{ path: '/Users/alice/work/attached-spec.pdf' }],
        attached_files: ['/Users/alice/work/attached-chart.png']
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-18T01:01:00Z',
        content: '',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/Users/alice/work/read-only-ignored.ts"' } },
          { name: 'run_command', args: { CommandLine: 'cat /Users/alice/work/cmd-ignored.md' } },
          { name: 'write_file', args: { Path: '"/Users/alice/work/created-by-ag.md"', Content: '# hi' } },
          { name: 'edit_file', args: { Path: '/Users/alice/work/edited-by-ag.ts', Target: 'a', Replacement: 'b' } }
        ]
      })
    ].join('\n')

    const agMsgs = parseTranscriptMessages(agJsonl)
    assert.equal(agMsgs.length, 2)
    assert.deepEqual(agMsgs[0].toolFilePaths, [
      '/Users/alice/work/attached-spec.pdf',
      '/Users/alice/work/attached-chart.png'
    ])
    assert.deepEqual(agMsgs[1].toolFilePaths, [
      '/Users/alice/work/created-by-ag.md',
      '/Users/alice/work/edited-by-ag.ts'
    ])
    assert.equal(agMsgs[1].toolFilePaths?.includes('/Users/alice/work/read-only-ignored.ts'), false)
    assert.equal(agMsgs[1].toolFilePaths?.includes('/Users/alice/work/cmd-ignored.md'), false)

    const claudeJsonl = JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-18T01:02:00Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: '/Users/alice/work/claude-read-ignored.ts' } },
          { type: 'tool_use', name: 'Write', input: { file_path: '/Users/alice/work/claude-written.md' } },
          { type: 'tool_use', name: 'Edit', input: { file_path: '/Users/alice/work/claude-edited.py' } }
        ]
      }
    })
    const claudeMsgs = parseTranscriptMessages(claudeJsonl)
    assert.equal(claudeMsgs.length, 1)
    assert.deepEqual(claudeMsgs[0].toolFilePaths, [
      '/Users/alice/work/claude-written.md',
      '/Users/alice/work/claude-edited.py'
    ])

    const codexJsonl = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-18T01:03:00Z',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: /Users/alice/work/codex-added.md\n+# hi\n*** Update File: /Users/alice/work/codex-updated.ts\n@@\n*** End Patch'
      }
    })
    const codexMsgs = parseTranscriptMessages(codexJsonl)
    assert.equal(codexMsgs.length, 1)
    assert.deepEqual(codexMsgs[0].toolFilePaths, [
      '/Users/alice/work/codex-added.md',
      '/Users/alice/work/codex-updated.ts'
    ])
  })

  test('extractUrlsFromText extracts Markdown links, bare & backtick URLs, balanced parens, and filters fenced code & noise', () => {
    const text = [
      '请看 [Orca 发布说明](https://GitHub.com:443/org/orca/pull/123) 和 [链接](https://news.ycombinator.com/)。',
      '维基百科条目：[Rust 语言](https://en.wikipedia.org/wiki/Rust_(programming_language)) 与括号内裸链接 (https://en.wikipedia.org/wiki/C_(programming_language))。',
      '本地调试地址：`http://localhost:3000/api/health?` 和重复链接 https://github.com/org/orca/pull/123#',
      '过滤掉噪音：https://example.com/demo https://user:secret@private.corp.io/token http://www.w3.org/2000/svg https://foo.dev/<id> https://bar.dev/${env} https://baz.dev/a...b',
      '过滤掉非 HTTP 协议：file:///Users/a/b.md javascript:alert(1) data:text/html,hi orca://open mailto:a@b.com wss://realtime.dev/ws',
      '```html',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://inside-fenced-code.dev/ignored">x</a></svg>',
      'curl https://also-fenced.dev/api',
      '```'
    ].join('\n')

    const urls = extractUrlsFromText(text)
    const byUrl = new Map(urls.map((u) => [u.normalizedUrl, u]))

    assert.equal(byUrl.size, 5)
    assert.equal(byUrl.get('https://github.com/org/orca/pull/123')?.label, 'Orca 发布说明')
    assert.equal(byUrl.get('https://news.ycombinator.com')?.label, undefined) // generic label "链接" ignored!
    assert.equal(byUrl.get('https://en.wikipedia.org/wiki/Rust_(programming_language)')?.label, 'Rust 语言')
    assert.ok(byUrl.has('https://en.wikipedia.org/wiki/C_(programming_language)'))
    assert.ok(byUrl.has('http://localhost:3000/api/health'))

    assert.equal(byUrl.has('https://example.com/demo'), false)
    assert.equal(byUrl.has('https://user:secret@private.corp.io/token'), false)
    assert.equal(byUrl.has('http://www.w3.org/2000/svg'), false)
    assert.equal(byUrl.has('https://inside-fenced-code.dev/ignored'), false)
    assert.equal(byUrl.has('https://also-fenced.dev/api'), false)
  })
})
