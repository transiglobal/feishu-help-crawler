#!/usr/bin/env node

/**
 * 增量网站爬虫 v2
 * 
 * 特性:
 * - SQLite Manifest 数据库（URL | last_modified | crawled_at | content_hash）
 * - 增量抓取：只抓取新页面或内容变化的页面
 * - 随机延迟：1-2秒之间，防封禁
 * - 内容 Hash 对比：判断是否需要更新
 * 
 * 用法: node crawl增量版.js <URL> [选项]
 * 
 * 选项:
 *   --depth <n>     抓取深度，默认3
 *   --max <n>       最大页面数，默认100
 *   --output <dir>  输出目录，默认 ~/web-crawl/{domain}/
 *   --force         强制重抓所有页面（忽略 hash 比对）
 *   --links-only    只采集链接，不抓取内容
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { URL } = require('url');
const crypto = require('crypto');

// ============== SQLite Manifest ==============
const Database = require('better-sqlite3');

class ManifestDB {
  constructor(dbPath) {
    this.db = new Database(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pages (
        url TEXT PRIMARY KEY,
        last_modified TEXT,
        crawled_at TEXT,
        content_hash TEXT,
        title TEXT,
        filename TEXT
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS crawl_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT,
        url TEXT,
        action TEXT,
        reason TEXT
      )
    `);
  }

  // 记录抓取日志
  log(url, action, reason) {
    const stmt = this.db.prepare('INSERT INTO crawl_log (timestamp, url, action, reason) VALUES (?, ?, ?, ?)');
    stmt.run(new Date().toISOString(), url, action, reason);
  }

  // 获取页面信息
  getPage(url) {
    const stmt = this.db.prepare('SELECT * FROM pages WHERE url = ?');
    return stmt.get(url);
  }

  // 更新页面信息
  updatePage(url, lastModified, contentHash, title, filename) {
    const stmt = this.db.prepare(`
      INSERT INTO pages (url, last_modified, crawled_at, content_hash, title, filename)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        last_modified = excluded.last_modified,
        crawled_at = excluded.crawled_at,
        content_hash = excluded.content_hash,
        title = excluded.title,
        filename = excluded.filename
    `);
    stmt.run(url, lastModified, new Date().toISOString(), contentHash, title, filename);
  }

  // 获取所有已抓取的 URL
  getAllUrls() {
    const stmt = this.db.prepare('SELECT url FROM pages');
    return stmt.all().map(r => r.url);
  }

  // 检查页面是否需要更新（hash 变了）
  needsUpdate(url, currentHash) {
    const page = this.getPage(url);
    if (!page) return { needs: true, reason: 'new' };
    if (page.content_hash !== currentHash) return { needs: true, reason: 'changed' };
    return { needs: false, reason: 'unchanged' };
  }

  // 获取统计信息
  getStats() {
    const total = this.db.prepare('SELECT COUNT(*) as count FROM pages').get().count;
    const lastCrawl = this.db.prepare('SELECT MAX(crawled_at) as last FROM pages').get().last;
    const todayStart = new Date().toISOString().split('T')[0] + 'T00:00:00.000Z';
    const today = this.db.prepare('SELECT COUNT(*) as count FROM pages WHERE crawled_at >= ?').get(todayStart).count;
    return { total, lastCrawl, today };
  }
}

// ============== 链接采集器（不抓内容） ==============
async function collectLinksOnly(startUrl, domain, maxCount = 1000) {
  console.log('\n🔍 链接采集模式（只采集，不抓内容）\n');
  
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const visited = new Set();
  const toCrawl = new Set([startUrl]);
  const allLinks = [];
  let count = 0;

  while (toCrawl.size > 0 && count < maxCount) {
    const url = Array.from(toCrawl)[0];
    toCrawl.delete(url);
    
    if (visited.has(url)) continue;
    visited.add(url);
    count++;

    const page = await browser.newPage();
    try {
      // 只发 HEAD 请求检查是否存在
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
      const lastMod = response?.headers()['last-modified'] || '';
      
      await page.waitForTimeout(randomDelay());
      
      // 提取链接
      const links = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('a[href]'))
          .map(a => a.href)
          .filter(h => h.startsWith('http'));
      });
      
      allLinks.push({ url, lastMod, links });
      
      if (count % 20 === 0) {
        console.log(`  已采集: ${count} 页, 待处理: ${toCrawl.size}`);
      }
      
      // 加入新链接
      for (const l of links) {
        try {
          const u = new URL(l);
          if (u.hostname.replace(/^www\./, '') === domain && !visited.has(l)) {
            toCrawl.add(l);
          }
        } catch {}
      }
    } catch (e) {
      // 忽略错误继续
    }
    await page.close();
  }

  await browser.close();
  return allLinks;
}

// ============== 随机延迟 ==============
function randomDelay() {
  return Math.floor(Math.random() * 1000) + 1000; // 1000-2000ms
}

// ============== 解析命令行参数 ==============
function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    url: '',
    depth: 3,
    maxCount: 100,
    outputDir: null,
    force: false,
    linksOnly: false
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
    } else if (args[i] === '--force') {
      options.force = true;
    } else if (args[i] === '--links-only') {
      options.linksOnly = true;
    } else if (!args[i].startsWith('--')) {
      options.url = args[i];
    }
  }
  
  return options;
}

// ============== 获取域名 ==============
function getDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}

// ============== 清理URL ==============
function cleanUrl(url) {
  try {
    const u = new URL(url);
    const trashParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid', 'ref', 'source', 'mc_cid', 'mc_eid'];
    trashParams.forEach(p => u.searchParams.delete(p));
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

// ============== 内容 Hash ==============
function hashContent(content) {
  return crypto.createHash('md5').update(content || '').digest('hex');
}

// ============== 提取页面内容 ==============
async function extractContent(page) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(800);
  
  const title = await page.evaluate(() => {
    const h1 = document.querySelector('h1');
    return h1 ? h1.textContent.trim() : document.title || '未命名';
  });
  
  const content = await page.evaluate(() => {
    const selectors = [
      'article', 'main[role="main"]', 'main', '[role="main"]',
      '.content', '.article-content', '.post-content', '.entry-content',
      '.markdown-body', '#content', '.content-body'
    ];
    
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.length > 500) {
        const clone = el.cloneNode(true);
        const remove = clone.querySelectorAll('nav, header:not(h1), footer, aside, [class*="sidebar"], script, style');
        remove.forEach(e => e.remove());
        return clone.innerHTML;
      }
    }
    
    const body = document.body.cloneNode(true);
    const remove = body.querySelectorAll('nav, header:not(h1), footer, aside, script, style');
    remove.forEach(e => e.remove());
    return body.textContent.length > 500 ? body.innerHTML : '';
  });
  
  const lastUpdate = await page.evaluate(() => {
    const el = document.querySelector('[class*="update"], time, [datetime]');
    return el ? (el.getAttribute('datetime') || el.textContent.trim() || '') : '';
  });

  const response = page.url();
  
  return { title, content, lastUpdate };
}

// ============== HTML转Markdown ==============
function htmlToMarkdown(html) {
  if (!html) return '';
  
  let md = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '');
  
  md = md.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
    const clean = text.replace(/<[^>]+>/g, '').trim();
    return `[${clean}](${href})`;
  });
  
  md = md.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, text) => {
    return `${'#'.repeat(parseInt(level))} ${text}\n\n`;
  });
  
  md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  md = md.replace(/<(em|i|u)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
  
  md = md.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_, c) => {
    return c.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, t) => `- ${t.replace(/<[^>]+>/g, '').trim()}\n`) + '\n';
  });
  md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, c) => {
    let i = 0;
    return c.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, t) => `${++i}. ${t.replace(/<[^>]+>/g, '').trim()}\n`) + '\n';
  });
  
  md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, c) => `\`\`\`\n${c.replace(/<[^>]+>/g, '').trim()}\n\`\`\`\n`);
  md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  
  md = md.replace(/<img[^>]*>/gi, (m) => {
    const src = m.match(/src="([^"]*)"/)?.[1] || '';
    const alt = m.match(/alt="([^"]*)"/)?.[1] || '';
    return src ? `![${alt}](${src})\n` : '';
  });
  
  md = md.replace(/<br\s*\/?>/gi, '\n');
  md = md.replace(/<\/?p[^>]*>/gi, '\n');
  md = md.replace(/<\/?div[^>]*>/gi, '\n');
  md = md.replace(/<[^>]+>/g, '');
  md = md.replace(/\n{3,}/g, '\n\n').trim();
  
  return md;
}

// ============== 保存页面 ==============
function savePage(article, outputDir) {
  const safeTitle = article.title
    .replace(/[<>:"/\\|?*\s]/g, '_')
    .replace(/_{2,}/g, '_')
    .substring(0, 80);
  
  const filename = `${safeTitle}.md`;
  const filepath = path.join(outputDir, filename);
  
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

// ============== 提取链接 ==============
async function extractLinks(page, domain) {
  return page.evaluate((dom) => {
    const links = Array.from(document.querySelectorAll('a[href]'));
    return links
      .map(a => {
        try {
          const href = a.href;
          const text = a.textContent.trim();
          if (href && text && text.length > 2 && !href.startsWith('javascript:') && !href.startsWith('#')) {
            return { href, text };
          }
        } catch {}
        return null;
      })
      .filter(Boolean);
  }, domain);
}

// ============== 增量抓取 ==============
async function crawlIncremental(startUrl, options, manifest) {
  const domain = getDomain(startUrl);
  const visited = new Set();
  const results = [];
  let count = 0;
  let skipped = 0;
  let changed = 0;

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  const queue = [startUrl];
  const toCrawl = new Set([startUrl]);

  console.log('='.repeat(60));
  console.log('增量爬虫 v2');
  console.log('='.repeat(60));
  console.log(`目标: ${startUrl}`);
  console.log(`强制重抓: ${options.force ? '是' : '否'}`);
  console.log(`输出: ${options.outputDir}`);
  console.log('='.repeat(60) + '\n');

  while (toCrawl.size > 0 && count < options.maxCount) {
    const currentUrl = Array.from(toCrawl)[0];
    toCrawl.delete(currentUrl);
    
    if (visited.has(currentUrl)) continue;
    visited.add(currentUrl);
    
    const clean = cleanUrl(currentUrl);
    const page = await browser.newPage();
    
    try {
      // 获取 Last-Modified
      const response = await page.goto(clean, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
      const lastMod = response?.headers()?.['last-modified'] || '';
      
      // 提取内容
      const content = await extractContent(page);
      const contentHash = hashContent(content.content);
      
      // 检查是否需要更新
      const check = manifest.needsUpdate(clean, contentHash);
      
      if (options.force || check.needs) {
        console.log(`[${count + 1}/${options.maxCount}] ${check.reason === 'new' ? '🆕 新' : check.reason === 'changed' ? '🔄 变更' : '⏭️ 未变'} ${cleanUrl(currentUrl)}`);
        
        if (content.title && content.content && content.content.length > 200) {
          const result = savePage({ ...content, url: page.url() }, options.outputDir);
          manifest.updatePage(clean, lastMod, contentHash, result.title, result.filename);
          manifest.log(clean, 'crawled', check.reason);
          results.push(result);
          if (check.reason === 'changed') changed++;
          count++;
        }
      } else {
        skipped++;
        manifest.log(clean, 'skipped', 'unchanged');
      }
      
      // 延迟
      await page.waitForTimeout(randomDelay());
      
      // 提取链接
      if (count < options.maxCount) {
        const allLinks = await extractLinks(page, domain);
        const nextLinks = allLinks
          .filter(l => {
            try {
              const u = new URL(l.href);
              return u.hostname.replace(/^www\./, '') === domain;
            } catch { return false; }
          })
          .map(l => cleanUrl(l.href))
          .filter(u => !visited.has(u));
        
        for (const link of nextLinks) {
          if (!toCrawl.has(link)) toCrawl.add(link);
        }
      }
      
    } catch (error) {
      manifest.log(clean, 'error', error.message);
      console.error(`  ✗ 失败: ${error.message}`);
    }
    
    await page.close();
    
    // 进度
    if (count % 10 === 0) {
      const stats = manifest.getStats();
      console.log(`\n📊 进度: 已抓 ${count} | 跳过 ${skipped} | 变更 ${changed} | 待处理 ${toCrawl.size}\n`);
    }
  }

  await browser.close();
  return { results, stats: { count, skipped, changed, total: manifest.getStats() } };
}

// ============== 生成索引 ==============
function generateIndex(results, outputDir, domain) {
  if (results.length === 0) return;
  
  const indexPath = path.join(outputDir, 'INDEX.md');
  let index = `# ${domain} 文档索引\n\n`;
  index += `> 生成时间: ${new Date().toLocaleString()}\n`;
  index += `> 共 ${results.length} 页\n\n---\n\n`;
  
  results.forEach((r, i) => {
    index += `${i + 1}. [${r.title}](./${r.filename})\n`;
  });
  
  fs.writeFileSync(indexPath, index, 'utf8');
}

// ============== 主函数 ==============
async function main() {
  const options = parseArgs();
  
  if (!options.url) {
    console.log(`
增量网站爬虫 v2
用法: node crawl增量版.js <URL> [选项]

选项:
  --depth <n>     抓取深度，默认3
  --max <n>       最大页面数，默认100
  --output <dir>  输出目录
  --force         强制重抓所有页面（忽略 hash 比对）
  --links-only    只采集链接，不抓取内容

示例:
  node crawl增量版.js https://example.com
  node crawl增量版.js https://example.com --max 200
  node crawl增量版.js https://example.com --force
`);
    process.exit(0);
  }
  
  const domain = getDomain(options.url);
  const outputDir = options.outputDir || path.join(process.env.HOME || '/home/trclaw', 'web-crawl', domain);
  const dbPath = path.join(outputDir, 'manifest.db');
  
  // 确保目录存在
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  
  // links-only 模式
  if (options.linksOnly) {
    const links = await collectLinksOnly(options.url, domain, options.maxCount);
    console.log(`\n✅ 链接采集完成，共 ${links.length} 页`);
    fs.writeFileSync(path.join(outputDir, 'links.json'), JSON.stringify(links, null, 2));
    console.log(`已保存到: ${path.join(outputDir, 'links.json')}`);
    process.exit(0);
  }
  
  // 初始化数据库
  const manifest = new ManifestDB(dbPath);
  const stats = manifest.getStats();
  
  console.log(`\n📦 Manifest 数据库: ${dbPath}`);
  console.log(`   已抓取: ${stats.total} 页`);
  console.log(`   最后抓取: ${stats.lastCrawl || '从未'}\n`);
  
  // 执行增量抓取
  options.outputDir = outputDir;
  const { results, stats: crawlStats } = await crawlIncremental(options.url, options, manifest);
  
  // 生成索引
  generateIndex(results, outputDir, domain);
  
  console.log('\n' + '='.repeat(60));
  console.log('抓取完成!');
  console.log(`新抓取: ${crawlStats.count} 页`);
  console.log(`跳过: ${crawlStats.skipped} 页`);
  console.log(`内容变更: ${crawlStats.changed} 页`);
  console.log(`输出目录: ${outputDir}`);
  console.log('='.repeat(60));
}

main().catch(console.error);
