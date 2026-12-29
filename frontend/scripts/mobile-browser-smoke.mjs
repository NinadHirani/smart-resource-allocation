import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium} = createRequire(import.meta.url)('playwright');
const base='http://127.0.0.1:3100';
const browser=await chromium.launch();
try {
  for(const viewport of [{width:320,height:568},{width:360,height:800},{width:412,height:915}]){
    const context=await browser.newContext({viewport,isMobile:true,hasTouch:true,deviceScaleFactor:2});
    let submitted=0;
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==base) return route.abort();
      if(url.pathname==='/api/reports/public-org/QA-DEMO' && route.request().method()==='GET')
        return route.fulfill({json:{org:{name:'Synthetic NGO',org_code:'QA-DEMO'}}});
      if(url.pathname==='/api/reports/public/QA-DEMO' && route.request().method()==='POST'){
        const data=route.request().postDataJSON();
        assert.equal(data.reporter_name,'Synthetic QA');
        assert.equal(data.location,'Fictional test location');
        assert.equal(data.affected_count,2);
        submitted++;
        return route.fulfill({json:{message:'Synthetic report accepted (mock only)'}});
      }
      if(url.pathname.startsWith('/api/')) return route.fulfill({status:401,json:{error:'No live backend in review'}});
      return route.continue();
    });
    const page=await context.newPage();
    async function visit(path,title){
      const response=await page.goto(base+path);
      assert.ok(response?.ok(),path);
      await page.getByRole('heading',{name:title,exact:true}).waitFor({state:'visible'});
      const width=await page.evaluate(()=>({content:document.documentElement.scrollWidth,viewport:window.innerWidth}));
      assert.ok(width.content<=width.viewport+2,path+' horizontal overflow '+width.content+' > '+width.viewport);
      console.log('PASS '+viewport.width+' '+path);
    }
    await visit('/','Turn scattered need reports into action-ready volunteer coordination.');
    await visit('/register','Start coordinating with clarity');
    await page.getByRole('button',{name:'Volunteer',exact:true}).tap();
    await page.getByRole('button',{name:'Join as Volunteer'}).waitFor({state:'visible'});
    await visit('/login','Sign in to your workspace');
    await page.getByLabel('Email').fill('tester@example.invalid');
    await page.getByLabel('Password').fill('synthetic-not-a-secret');
    await page.getByRole('button',{name:'Show',exact:true}).tap();
    assert.equal(await page.locator('.password-row input').getAttribute('type'),'text');
    await visit('/report/QA-DEMO','Report a community need');
    await page.getByLabel('Reporter Name').fill('Synthetic QA');
    await page.getByLabel('Location').fill('Fictional test location');
    await page.getByLabel('Affected Count').fill('2');
    await page.getByLabel('Description').fill('Synthetic report to validate phone form. No real incident.');
    await page.getByRole('button',{name:'Submit Report'}).tap();
    await page.getByText('Synthetic report accepted (mock only)').waitFor({state:'visible'});
    assert.equal(submitted,1);
    await page.goto(base+'/admin');
    await page.waitForURL(base+'/login');
    console.log('PASS '+viewport.width+' mocked field report and protected-route gate (no database writes)');
    await context.close();
  }
}finally{await browser.close()}
