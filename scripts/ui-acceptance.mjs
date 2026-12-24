// Isolated Chromium, isolated SQLite, no accounts, external traffic or OS clipboard access.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import express from 'express'
import { sandbox, seed } from './flows.mjs'
const executablePath=[process.env.CHROME_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(s=>s&&existsSync(s))
if(!executablePath)throw new Error('请设置 CHROME_PATH 指向 Chrome 浏览器')
const ctx=await sandbox()
let browser
try {
  ctx.app.use(express.static(process.env.UI_DIST ? resolve(process.env.UI_DIST) : resolve(import.meta.dirname,'../dist')))
  const {url,db,api}=ctx
  const {project,memory}=await seed(ctx)
  await api('/memories/'+memory.id,{action:'edit',content:'商品图输出宽度 1200px，背景透明',reason:'补充透明背景'})
  await api('/memories',{title:'发布检查',content:'下一步验证透明背景',project_id:project.id,category:'task',status:'candidate'})
  browser=await chromium.launch({executablePath,headless:true})
  const errors=[]
  const routes=['overview','projects','memories','conflicts','coverage','handoff','backups','settings']
  for (const width of [1440,390]) {
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},colorScheme:'light',locale:'zh-CN',reducedMotion:'reduce'})
    await context.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__copied=text}}}))
    const page=await context.newPage()
    page.setDefaultTimeout(6500)
    page.on('pageerror',err=>errors.push(err.message))
    page.on('console',msg=>{if(msg.type()==='error') errors.push(msg.text())})
    page.on('response',res=>{if(res.status()>=400) errors.push(res.status()+' '+new URL(res.url()).pathname)})
    await page.route('**/*',route=>route.request().url().startsWith(url+'/')?route.continue():route.abort())
    const go = async key=>{
      await page.goto(url+'/#'+key)
      await page.waitForSelector(`nav a[aria-current="page"][href="#${key}"]`,{state:'attached'})
      await page.locator('main h1').first().waitFor()
      await page.waitForFunction(()=>!document.querySelector('main .skeleton'))
      await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})
      assert.equal(await page.locator('main [role="alert"]').count(),0,`${key} 页面报错`)
      const report=await page.evaluate(()=>({root:document.documentElement.scrollWidth,view:innerWidth,main:document.querySelector('main').getBoundingClientRect().width,n:document.querySelector('main').innerText.length,theme:document.documentElement.dataset.theme}))
      assert.ok(report.root<=report.view+1 && report.main>=width*.55 && report.n>12,`${key} ${JSON.stringify(report)}`)
      if(process.env.MH_SHOTS && key==='overview') await page.screenshot({path:resolve('data',`qa-${width}-${report.theme}.png`)})
    }
    for (const theme of ['light','dark']) {
      if(theme==='dark') await page.getByRole('button',{name:'切换深色'}).click()
      for(const key of routes) {
        await go(key)
        assert.equal(await page.locator('html').getAttribute('data-theme'),theme)
      }
      console.log(`✓ ${width}px ${theme} ${routes.length} 页正常渲染，无页面横向溢出`)
    }
    await page.keyboard.press('Control+k')
    const dialog=page.locator('dialog[open]').last()
    await dialog.locator('input[type=search]').fill('预览图尺寸')
    await dialog.locator('[data-idx="0"]').click()
    await dialog.getByText('历史与 Diff',{exact:true}).click()
    await dialog.getByText('回滚至 v1',{exact:true}).waitFor()
    await dialog.getByText('详情',{exact:true}).click()
    await dialog.getByText('查看原始会话',{exact:true}).click()
    await dialog.getByText(/最终确认输出宽度/).first().waitFor()
    assert.ok((await api('/memories/'+memory.id)).hit_count>0)
    await page.keyboard.press('Escape');await page.keyboard.press('Escape')
    await go('handoff')
    await page.getByLabel('选择项目').selectOption(project.id)
    await page.getByRole('button',{name:'复制接续说明'}).click()
    await page.waitForFunction(()=>window.__copied?.includes('商品图自动化'))
    const download=async btn=>{
      const [file]=await Promise.all([page.waitForEvent('download'),btn.click()])
      const content=await readFile(await file.path(),'utf8')
      await file.delete(); return content
    }
    if (width===390) await page.getByText('更多导出',{exact:true}).click()
    assert.match(await download(page.getByRole('button',{name:'导出 .md'})),/1200px/)
    await go('settings')
    await page.getByRole('button',{name:'手动同步',exact:true}).click()
    const data=await download(page.getByRole('button',{name:/导出.*(?:JSON|Bundle|同步包)/}).first())
    assert.equal(JSON.parse(data).memories.length,2)
    await page.locator('input[type=file]').setInputFiles({name:'example.json',mimeType:'application/json',buffer:Buffer.from(data)})
    await page.getByRole('button',{name:'确认合入'}).click()
    await page.getByRole('button',{name:'确认合入'}).waitFor({state:'detached'})
    assert.equal(db.prepare('select count(*) n from memories').get().n,2)
    await context.close()
    console.log(`✓ ${width}px Ctrl+K → Diff → 消息，复制接续包、下载 Markdown、导出与重放 Bundle`)
  }
  assert.deepEqual(errors,[])
  console.log('✓ 未捕获异常、控制台错误和失败请求均为 0')
} finally {await browser?.close();await ctx.close()}
