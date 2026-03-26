---
name: web-crawler
description: 通用网站爬虫工具。使用Playwright抓取任意网站的页面内容，支持深度控制、去重和批量抓取，输出为本地Markdown文件。当用户要求"抓取网站"、"爬取网页"、"抓取URL"、"抓取网页内容"时使用此技能。
---

# 通用网站爬虫

## 功能说明

使用 Playwright 无头浏览器抓取任意网站的页面，支持：
- 深度控制（默认3层）
- 数量限制（默认100页）
- 全局去重（同一URL只抓一次）
- 同域名限制（只抓取同域名链接）

## 使用方法

### 基本用法

```bash
cd ~/.openclaw/workspace/skills/feishu-help-crawler/scripts
node crawl.js <URL>
```

### 参数选项

| 参数 | 默认值 | 说明 |
|-----|-------|------|
| `--depth <n>` | 3 | 抓取深度（层数） |
| `--max <n>` | 100 | 最大页面数 |
| `--output <dir>` | ~/web-crawl/{domain}/ | 输出目录 |

### 示例

```bash
# 抓取整个网站（默认深度3，最多100页）
node crawl.js https://example.com

# 深度2，最多50页
node crawl.js https://example.com --depth 2 --max 50

# 指定输出目录
node crawl.js https://example.com --output ~/my-crawl
```

## 输出

保存到：`~/web-crawl/{domain}/`

生成文件：
- `{页面标题}.md` - 每页一个Markdown文件
- `INDEX.md` - 分类索引

## 技术实现

- **Playwright**: 浏览器自动化，处理JS动态渲染
- **BFS遍历**: 按深度逐层抓取
- **全局去重**: 使用URL清理+Set去重
- **HTML→Markdown**: 自定义转换逻辑

## 特性

- ✅ 支持任意网站（不限于飞书）
- ✅ 深度控制（默认3层）
- ✅ 数量限制（默认100个）
- ✅ 全局去重（相同URL只抓一次）
- ✅ 自动跳过已访问URL
- ✅ 移除UTM等追踪参数
- ✅ 生成索引文件
