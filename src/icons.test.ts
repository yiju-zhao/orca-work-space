import { assert, describe, test } from 'orca/testing'
import { getFileIconInfo, icon, type IconName } from './icons'

describe('inline Lucide-style SVG icon library', () => {
  test('renders crisp inline SVGs with standard stroke attributes for every icon', () => {
    const names: IconName[] = [
      'fileText',
      'image',
      'globe',
      'link',
      'braces',
      'code',
      'archive',
      'file',
      'shieldAlert',
      'pin',
      'plus',
      'refreshCw',
      'settings',
      'search',
      'x',
      'chevronRight',
      'chevronDown',
      'arrowLeft',
      'copy',
      'check',
      'externalLink',
      'appWindow',
      'eye',
      'pencil',
      'columns',
      'save',
      'download',
      'server',
      'folder',
      'fileQuestion',
      'alertCircle'
    ]
    for (const name of names) {
      const svg = icon(name, { size: 15, className: 'extra' })
      assert.ok(svg.startsWith('<svg '), `icon ${name} starts with <svg`)
      assert.ok(svg.includes('viewBox="0 0 24 24"'), `icon ${name} has 24x24 viewBox`)
      assert.ok(svg.includes('stroke="currentColor"'), `icon ${name} uses currentColor`)
      assert.ok(svg.includes('width="15" height="15"'), `icon ${name} applies custom size`)
      assert.ok(svg.includes('class="ws-icon extra"'), `icon ${name} merges className`)
      assert.ok(svg.endsWith('</svg>'), `icon ${name} closes cleanly`)
    }
  })

  test('maps file categories, archives, and protected files to semantic icons and tones', () => {
    assert.deepEqual(getFileIconInfo({ category: 'markdown', ext: '.md', protected: true }), {
      name: 'shieldAlert',
      tone: 'protected'
    })
    assert.deepEqual(getFileIconInfo({ category: 'other', ext: '.tar.gz', protected: false }), {
      name: 'file',
      tone: 'other'
    })
    assert.deepEqual(getFileIconInfo({ category: 'other', ext: '.zip', protected: false }), {
      name: 'archive',
      tone: 'archive'
    })
    assert.deepEqual(getFileIconInfo({ category: 'markdown', ext: '.md', protected: false }), {
      name: 'fileText',
      tone: 'doc'
    })
    assert.deepEqual(
      getFileIconInfo({ entryKind: 'url', category: 'url', ext: '', protected: false }),
      {
        name: 'globe',
        tone: 'url'
      }
    )
    assert.deepEqual(getFileIconInfo({ category: 'image', ext: '.png', protected: false }), {
      name: 'image',
      tone: 'image'
    })
    assert.deepEqual(getFileIconInfo({ category: 'html', ext: '.html', protected: false }), {
      name: 'globe',
      tone: 'html'
    })
    assert.deepEqual(getFileIconInfo({ category: 'json', ext: '.json', protected: false }), {
      name: 'braces',
      tone: 'json'
    })
    assert.deepEqual(getFileIconInfo({ category: 'code', ext: '.ts', protected: false }), {
      name: 'code',
      tone: 'code'
    })
  })
})
