import { Fragment, type ReactNode } from 'react'

import { splitVaultTokens } from '../lib/vaultChip'
import { CopyButton } from './CopyButton'
import { MediaBlock } from './MediaBlock'
import { VaultChip } from './VaultChip'

/** A fenced code block, with its language and a copy button. */
function CodeBlock({ code, lang }: { code: string; lang: string }): JSX.Element {
  return (
    <div className="md-code">
      <div className="md-code-h">
        <span>{lang === '' ? 'Code' : lang}</span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <pre>
        <code>{vaultRuns(code, 'fence')}</code>
      </pre>
    </div>
  )
}

/**
 * Very small markdown: headings, bold, inline code, paragraphs, numbered and bulleted lists, rules, and links.
 *
 * A Vault ref in a line (`[vault:ref]`, `[vault:ref.field]`, or the double-braced form an agent writes) is drawn as a
 * chip (ui/VaultChip.tsx): the item's name, pressed to show the value once. It is split out before the markdown so a
 * ref the agent writes always reads as the item and never as a bare token.
 */
function inline(text: string, keyPrefix: string, onWikiLink?: (name: string) => void, onLink?: (url: string) => void): ReactNode[] {
  return inlineMarkdown(text, keyPrefix, onWikiLink, onLink)
}

function vaultRuns(text: string, keyPrefix: string): ReactNode[] {
  return splitVaultTokens(text).map((span, index) =>
    span.kind === 'vault' ? (
      <VaultChip key={`${keyPrefix}-v${index}`} itemRef={span.token.ref} field={span.token.field} text={span.token.text} />
    ) : span.text,
  )
}

function inlineMarkdown(text: string, keyPrefix: string, onWikiLink?: (name: string) => void, onLink?: (url: string) => void): ReactNode[] {
  // Hide Vault tokens while parsing delimiters so square-bracket refs can appear in link labels too.
  const tokens: string[] = []
  const marker = '\u0000'
  const marked = splitVaultTokens(text).map((span) => {
    if (span.kind === 'text') return span.text.replaceAll(marker, marker + marker)
    return `${marker}${tokens.push(span.token.raw) - 1}${marker}`
  }).join('')
  const restore = (value: string): string => value.replace(/\u0000(\d*)\u0000/g, (_, index: string) =>
    index === '' ? marker : tokens[Number(index)] ?? '',
  )
  const parts = marked.split(/(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g)
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`
    const web = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    if (web) {
      const label = restore(web[1] ?? '')
      const url = restore(web[2] ?? '')
      if (splitVaultTokens(label + url).some((span) => span.kind === 'vault')) {
        return <Fragment key={key}>{vaultRuns(restore(part), key)}</Fragment>
      }
      return onLink ? (
        <button key={key} type="button" className="linkish" title={url} onClick={() => onLink(url)}>
          {label}
        </button>
      ) : (
        <Fragment key={key}>{label}</Fragment>
      )
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <b key={key}>{vaultRuns(restore(part.slice(2, -2)), key)}</b>
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={key}>{vaultRuns(restore(part.slice(1, -1)), key)}</code>
    }
    const link = /^\[\[([^\]]+)\]\]$/.exec(part)
    if (link) {
      const name = restore(link[1]?.trim() ?? '')
      if (splitVaultTokens(name).some((span) => span.kind === 'vault')) return <Fragment key={key}>{vaultRuns(name, key)}</Fragment>
      if (onWikiLink && name !== '') {
        return (
          <button key={key} type="button" className="linkish" onClick={() => onWikiLink(name)}>
            {name}
          </button>
        )
      }
      return <Fragment key={key}>{name}</Fragment>
    }
    return <Fragment key={key}>{vaultRuns(restore(part), key)}</Fragment>
  })
}

export function Markdown({
  text,
  onWikiLink,
  onLink,
}: {
  text: string
  /** When given, `[[Page]]` becomes a real button that navigates to (or creates) that memory page. */
  onWikiLink?: (name: string) => void
  /** When given, `[words](https://...)` becomes a button that opens the address; otherwise only the words show. */
  onLink?: (url: string) => void
}): JSX.Element {
  const blocks: ReactNode[] = []
  let paragraph: string[] = []
  let numbered: string[] = []
  let bulleted: string[] = []

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    const key = `p-${blocks.length}`
    blocks.push(
      <p key={key}>
        {paragraph.map((line, index) => (
          <Fragment key={`${key}-${index}`}>
            {index > 0 ? <br /> : null}
            {inline(line, `${key}-${index}`, onWikiLink, onLink)}
          </Fragment>
        ))}
      </p>,
    )
    paragraph = []
  }

  const flushNumbered = (): void => {
    if (numbered.length === 0) return
    const key = `ol-${blocks.length}`
    blocks.push(
      <ol key={key}>
        {numbered.map((item, index) => (
          <li key={`${key}-${index}`}>{inline(item, `${key}-${index}`, onWikiLink, onLink)}</li>
        ))}
      </ol>,
    )
    numbered = []
  }

  const flushBulleted = (): void => {
    if (bulleted.length === 0) return
    const key = `ul-${blocks.length}`
    blocks.push(
      <ul key={key}>
        {bulleted.map((item, index) => (
          <li key={`${key}-${index}`}>{inline(item, `${key}-${index}`, onWikiLink, onLink)}</li>
        ))}
      </ul>,
    )
    bulleted = []
  }

  const flushAll = (): void => {
    flushParagraph()
    flushNumbered()
    flushBulleted()
  }

  let fence: { lang: string; lines: string[] } | null = null
  for (const line of text.split('\n')) {
    // Fenced code (```lang ... ```): kept exactly as written, with a copy button.
    const fenceLine = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line)
    if (fence !== null) {
      if (fenceLine !== null && fenceLine[1] === '') {
        blocks.push(<CodeBlock key={`code-${blocks.length}`} code={fence.lines.join('\n')} lang={fence.lang} />)
        fence = null
      } else {
        fence.lines.push(line)
      }
      continue
    }
    if (fenceLine !== null) {
      flushAll()
      fence = { lang: fenceLine[1] ?? '', lines: [] }
      continue
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushAll()
      blocks.push(<hr className="md-hr" key={`hr-${blocks.length}`} />)
      continue
    }
    // A picture on its own line: ![alt](agent-media://f/<token>) or ![alt](https://...), drawn by the media block.
    const picture = /^\s*!\[([^\]]*)\]\(\s*([^)\s]+)\s*\)\s*$/.exec(line)
    if (picture && !splitVaultTokens(line).some((span) => span.kind === 'vault')) {
      flushAll()
      blocks.push(<MediaBlock key={`pic-${blocks.length}`} kind="image" src={picture[2] ?? ''} name={picture[1] ?? ''} />)
      continue
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      flushAll()
      const level = heading[1]?.length ?? 1
      blocks.push(
        <div className={level > 2 ? 'md-h sub' : 'md-h'} key={`h-${blocks.length}`}>
          {inline(heading[2] ?? '', `h-${blocks.length}`, onWikiLink, onLink)}
        </div>,
      )
      continue
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      flushParagraph()
      flushNumbered()
      bulleted.push(bullet[1] ?? '')
      continue
    }
    const item = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (item) {
      flushParagraph()
      flushBulleted()
      numbered.push(item[1] ?? '')
      continue
    }
    flushNumbered()
    flushBulleted()
    if (line.trim() === '') flushParagraph()
    else paragraph.push(line)
  }
  // A block still open at the end (a reply that is still streaming) shows what it has so far.
  if (fence !== null) blocks.push(<CodeBlock key={`code-${blocks.length}`} code={fence.lines.join('\n')} lang={fence.lang} />)
  flushAll()

  return <>{blocks}</>
}
