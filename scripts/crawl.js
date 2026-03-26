#!/usr/bin/env node

/**
 * 通用网站爬虫
 * 使用Playwright抓取任意网站的文档页面，支持深度控制和去重
 * 
 * 用法: node crawl.js <URL> [选项]
 * 
 * 选项:
 *   --depth <n>     抓取深度，默认3
 *   --max <n>       最大页面数，默认100
 *   --output <dir>  输出目录，默认 ~/web-crawl/{domain}/
 * 
 * 示例:
 *   node crawl.js https://example.com
 *   node crawl.js https://example.com --depth 2 --max 50
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { URL } = require('url');

// 解析命令行参数
function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    url: '',
    depth: 3,
    maxCount: 100,
    outputDir: null
  };
  
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--depth' && args[i + 1]) {
      options.depth = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--max' && args[i + 1]) {
      options.maxCount = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--output' && args[i + 1]) {
      options.outputDir = args[i + 1];
      i++;
    } else if (!args[i].startsWith('--')) {
      options.url = args[i];
    }
  }
  
  return options;
}

// 获取域名
function getDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}

// 配置
const options = parseArgs();
const CONFIG = {
  baseUrl: options.url,
  domain: getDomain(options.url),
  outputDir: options.outputDir || path.join(process.env.HOME || '/home/trclaw', 'web-crawl', getDomain(options.url)),
  depth: options.depth,
  maxCount: options.maxCount,
  delay: 1500,
  timeout: 30000
};

// 全局去重和计数
const visited = new Set();
const results = [];
let count = 0;

// 确保输出目录存在
if (!fs.existsSync(CONFIG.outputDir)) {
  fs.mkdirSync(CONFIG.outputDir, { recursive: true });
}

// 判断是否为同域名链接
function isSameDomain(href) {
  try {
    const u = new URL(href);
    return u.hostname.replace(/^www\./, '') === CONFIG.domain;
  } catch {
    return false;
  }
}

// 清理URL（移除hash、query中常见的追踪参数）
function cleanUrl(url) {
  try {
    const u = new URL(url);
    // 移除常见追踪参数
    const trashParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid', 'ref', 'source', 'mc_cid', 'mc_eid'];
    trashParams.forEach(p => u.searchParams.delete(p));
    // 移除hash
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * 从页面提取正文内容
 */
async function extractContent(page) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1500);
  
  const title = await page.evaluate(() => {
    const h1 = document.querySelector('h1');
    return h1 ? h1.textContent.trim() : document.title || '未命名';
  });
  
  // 尝试多种策略找正文
  const content = await page.evaluate(() => {
    // 策略1: article, main, [role="main"]
    const selectors = [
      'article',
      'main[role="main"]',
      'main',
      '[role="main"]',
      '.content',
      '.article-content',
      '.post-content',
      '.entry-content',
      '.article-body',
      '.doc-body',
      '.markdown-body',
      '#content',
      '.content-body'
    ];
    
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.length > 500) {
        const clone = el.cloneNode(true);
        // 移除无关元素
        const remove = clone.querySelectorAll('nav, header:not(h1), footer, aside, [class*="sidebar"], [class*="nav"], [class*="menu"], [class*="related"], [class*="share"], [class*="comment"], [class*="footer"], script, style, [role="navigation"], [role="banner"]');
        remove.forEach(e => e.remove());
        return clone.innerHTML;
      }
    }
    
    // 策略2: 找最大的文本块
    const body = document.body.cloneNode(true);
    const remove = body.querySelectorAll('nav, header:not(h1), footer, aside, script, style, [class*="nav"], [class*="sidebar"], [class*="footer"], [class*="menu"]');
    remove.forEach(e => e.remove());
    
    if (body.textContent.length > 500) {
      return body.innerHTML;
    }
    
    return '';
  });
  
  const lastUpdate = await page.evaluate(() => {
    const el = document.querySelector('[class*="update"], [class*="time"], [class*="date"], time, [datetime]');
    return el ? (el.textContent.trim() || el.getAttribute('datetime') || '') : '';
  });
  
  return {
    title,
    content,
    lastUpdate,
    url: page.url()
  };
}

/**
 * HTML转Markdown
 */
function htmlToMarkdown(html) {
  if (!html) return '';
  
  let md = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '');
  
  // 链接
  md = md.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
    const clean = text.replace(/<[^>]+>/g, '').trim();
    return `[${clean}](${href})`;
  });
  
  // 标题
  md = md.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, text) => {
    const prefix = '#'.repeat(parseInt(level));
    return `${prefix} ${text}\n\n`;
  });
  
  // 粗体斜体
  md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  md = md.replace(/<(em|i|u)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
  
  // 列表
  md = md.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_, c) => {
    return c.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, t) => `- ${t.replace(/<[^>]+>/g, '').trim()}\n`) + '\n';
  });
  md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, c) => {
    let i = 0;
    return c.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, t) => `${++i}. ${t.replace(/<[^>]+>/g, '').trim()}\n`) + '\n';
  });
  
  // 代码
  md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => `\`\`\`\n${c.replace(/<[^>]+>/g, '').trim()}\n\`\`\`\n`);
  md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  
  // 图片
  md = md.replace(/<img[^>]*>/gi, (m) => {
    const src = m.match(/src="([^"]*)"/)?.[1] || '';
    const alt = m.match(/alt="([^"]*)"/)?.[1] || '';
    return src ? `![${alt}](${src})\n` : '';
  });
  
  // 换行段落
  md = md.replace(/<br\s*\/?>/gi, '\n');
  md = md.replace(/<\/?p[^>]*>/gi, '\n');
  md = md.replace(/<\/?div[^>]*>/gi, '\n');
  
  // 清理标签
  md = md.replace(/<[^>]+>/g, '');
  
  // 清理
  md = md.replace(/\n{3,}/g, '\n\n').trim();
  
  return md;
}

/**
 * 保存页面为Markdown
 */
function savePage(article) {
  const safeTitle = article.title
    .replace(/[<>:"/\\|?*\s]/g, '_')
    .replace(/_{2,}/g, '_')
    .substring(0, 80);
  
  const filename = `${safeTitle}.md`;
  const filepath = path.join(CONFIG.outputDir, filename);
  
  const frontmatter = `---
title: "${article.title}"
url: ${article.url}
crawledAt: "${new Date().toISOString()}"
---

`;
  
  const markdown = frontmatter + htmlToMarkdown(article.content);
  fs.writeFileSync(filepath, markdown, 'utf8');
  
  return { filename, title: article.title, url: article.url };
}

/**
 * 从页面提取同域名链接
 */
async function extractLinks(page) {
  return page.evaluate(() => {
    const links = Array.from(document.querySelectorAll('a[href]'));
    return links
      .map(a => {
        try {
          const href = a.href;
          const text = a.textContent.trim();
          // 过滤：必须有有效文本、有效href
          if (href && text && text.length > 2 && !href.startsWith('javascript:') && !href.startsWith('#')) {
            return { href, text };
          }
        } catch {}
        return null;
      })
      .filter(Boolean);
  });
}

/**
 * 抓取单个页面
 */
async function crawlPage(browser, url, currentDepth) {
  const clean = cleanUrl(url);
  
  if (visited.has(clean)) return [];
  if (count >= CONFIG.maxCount) return [];
  if (currentDepth > CONFIG.depth) return [];
  
  visited.add(clean);
  count++;
  
  const page = await browser.newPage();
  
  try {
    console.log(`[${count}/${CONFIG.maxCount}] ${'  '.repeat(currentDepth - 1)}↳ ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeout });
    
    const content = await extractContent(page);
    
    if (content.title && content.content && content.content.length > 200) {
      const result = savePage(content);
      results.push(result);
    }
    
    await page.waitForTimeout(CONFIG.delay);
    
    // 提取链接继续抓取
    if (currentDepth < CONFIG.depth && count < CONFIG.maxCount) {
      const allLinks = await extractLinks(page);
      const nextLinks = allLinks
        .filter(l => isSameDomain(l.href))
        .map(l => cleanUrl(l.href))
        .filter(u => !visited.has(u));
      
      return nextLinks;
    }
    
    return [];
    
  } catch (error) {
    console.error(`  ✗ 失败: ${error.message}`);
    return [];
  } finally {
    await page.close();
  }
}

/**
 * BFS 遍历抓取
 */
async function crawlWebsite(startUrl) {
  console.log('='.repeat(60));
  console.log('通用网站爬虫');
  console.log('='.repeat(60));
  console.log(`目标: ${startUrl}`);
  console.log(`域名: ${CONFIG.domain}`);
  console.log(`深度: ${CONFIG.depth}`);
  console.log(`最大页面: ${CONFIG.maxCount}`);
  console.log(`输出: ${CONFIG.outputDir}`);
  console.log('='.repeat(60) + '\n');
  
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  
  const queue = [startUrl];
  const toCrawl = new Set([startUrl]);
  
  while (toCrawl.size > 0 && count < CONFIG.maxCount) {
    const currentUrl = Array.from(toCrawl)[0];
    toCrawl.delete(currentUrl);
    
    const nextLinks = await crawlPage(browser, currentUrl, 1);
    
    for (const link of nextLinks) {
      if (!visited.has(link) && !toCrawl.has(link)) {
        toCrawl.add(link);
      }
    }
    
    // 每层处理完后显示进度
    if (count % 10 === 0) {
      console.log(`\n进度: ${count} 页已抓取, ${toCrawl.size} 待处理\n`);
    }
  }
  
  await browser.close();
  
  return results;
}

/**
 * 生成索引
 */
function generateIndex() {
  if (results.length === 0) return;
  
  const indexPath = path.join(CONFIG.outputDir, 'INDEX.md');
  let index = `# ${CONFIG.domain} 文档索引\n\n`;
  index += `> 生成时间: ${new Date().toLocaleString()}\n`;
  index += `> 共 ${results.length} 页\n\n---\n\n`;
  
  results.forEach((r, i) => {
    index += `${i + 1}. [${r.title}](./${r.filename})\n`;
  });
  
  fs.writeFileSync(indexPath, index, 'utf8');
  console.log(`\n✓ 已生成索引: INDEX.md`);
}

/**
 * 主函数
 */
async function main() {
  if (!CONFIG.baseUrl) {
    console.log(`
通用网站爬虫
用法: node crawl.js <URL> [选项]

选项:
  --depth <n>     抓取深度，默认3
  --max <n>       最大页面数，默认100
  --output <dir>  输出目录

示例:
  node crawl.js https://example.com
  node crawl.js https://example.com --depth 2 --max 50
  node crawl.js https://example.com --output ~/my-crawl
`);
    process.exit(0);
  }
  
  console.log(`\n开始时间: ${new Date().toLocaleString()}\n`);
  
  const results = await crawlWebsite(CONFIG.baseUrl);
  
  generateIndex();
  
  console.log('\n' + '='.repeat(60));
  console.log('抓取完成!');
  console.log(`成功: ${results.length} 页`);
  console.log(`输出目录: ${CONFIG.outputDir}`);
  console.log('='.repeat(60));
}

main().catch(console.error);
