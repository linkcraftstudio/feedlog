import { createHash } from 'node:crypto'
import { parseDocument } from 'htmlparser2'
import { collectWebsitePageData, extractStructuredFaqAnswers } from './page-data'
import { CrawlError, type fetchWebSourceUrl, type CrawlResponse } from './fetch'
import { analyzeWebSourceDom } from './content'
import { blocksWebSourceIndexing } from './index-policy'

export interface WebSourcePageOptions { fetcher?: typeof fetchWebSourceUrl; collectData?: boolean; dataAllows?: (url: string) => boolean }

export async function processWebSourcePage(response: CrawlResponse, options: WebSourcePageOptions = {}) {
  if (response.status >= 400) throw new CrawlError(`http_${response.status}`, response.status === 429 || response.status >= 500)
  if (!/text\/html|application\/xhtml\+xml/i.test(response.headers['content-type'] ?? 'text/html')) throw new CrawlError('unsupported_content_type')
  if (blocksWebSourceIndexing(response.headers['x-robots-tag'])) throw new CrawlError('page_noindex')
  // Parse once and share the DOM across FAQ metadata, structured data collection,
  // page readiness inspection, and markdown extraction.
  const dom = parseDocument(response.body, { decodeEntities: true })
  const faqAnswers = extractStructuredFaqAnswers(dom)
  const data = options.collectData ? await collectWebsitePageData(response, options.fetcher, options.dataAllows, dom) : undefined
  const analyzed = analyzeWebSourceDom(dom, response.url, { faqAnswers })
  const dataBacked = !!data?.canHydrate && data.candidates.length > 0
  if (analyzed.inspection.needsBrowser && !dataBacked) throw new CrawlError('page_requires_rendering')
  const content = analyzed.extract(dataBacked)
  if (data) {
    data.requiresSelection = analyzed.inspection.needsBrowser
    content.hash = createHash('sha256').update(content.hash + data.hash).digest('hex')
  }
  return { response, content: { ...content, url: response.url, data }, fetchMode: 'http' as const, dataBacked: data?.external ?? false }
}
