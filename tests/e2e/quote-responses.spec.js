import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
test('Mobile customer response is explicit and appears under the matching quote filter',async({page})=>{
 await page.setViewportSize({width:375,height:820});
 const token='x'.repeat(43),posts=[];
 await page.route('**/*',route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(req.resourceType()==='document')return route.fulfill({contentType:'text/html; charset=utf-8',
   body:readFileSync(new URL('../../'+(path==='/quote.html'?'quote.html':'index.html'),import.meta.url),'utf8')});
  let json={ok:true,orders:[],customers:[],calculations:[],executors:[],members:[],invitations:[]};
  if(path==='/api/quotes/public'){
   if(req.method()==='POST')posts.push(req.postDataJSON());
   else json={quote:{type:'regular',area:50,totalAmount:4500,expiresAt:4000000000},company:{name:'Demo'},client:{}};
  }
  if(path==='/api/auth/me')json={user:{id:'u'},companies:[{companyId:'a',role:'owner',companyName:'Demo'}]};
  if(path==='/api/settings')json={company:{name:'Demo'},settings:{rates:{regular:90,general:160,after:220},extras:{windows:350}}};
  if(path==='/api/quotes')json={links:['Anna','Olga'].map((clientName,i)=>({clientName,id:String(i),createdAt:100,
   expiresAt:4000000000,totalAmount:4500,...(!i?{decision:posts[0].decision,respondedAt:200}:{})}))};
  return route.fulfill({json});
 });
 await page.goto('https://example.test/quote.html?t='+token);
 const send=page.locator('.decision button');
 await expect(send).toBeDisabled();
 await page.locator('.decision select').selectOption('changes');
 expect(posts).toHaveLength(0);
 await send.click();
 await expect(page.locator('.decision [role=status]')).toContainText('Ответ передан');
 expect(posts).toEqual([{token,decision:'changes'}]);
 await page.goto('https://example.test/');
 await page.click('#menuToggle');
 await page.click('[data-page=history]');
 await page.click('#refreshQuoteReplies');
 await expect(page.locator('#quoteLinksList')).toContainText('Нужны изменения');
 await page.selectOption('#quoteDecision','changes');
 await expect(page.locator('#quoteLinksList .record:visible')).toHaveCount(1);
 await expect(page.locator('#quoteLinksList .record:visible')).toContainText('Anna');
 await page.selectOption('#quoteDecision','pending');
 await expect(page.locator('#quoteLinksList .record:visible')).toContainText('Olga');
 await page.click('#quoteReset');
 await expect(page.locator('#quoteLinksList .record:visible')).toHaveCount(2);
});
