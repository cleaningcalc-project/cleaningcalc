import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
test('Mobile customer response is explicit and appears under the matching quote filter',async({page})=>{
 await page.setViewportSize({width:375,height:820});
 const token='x'.repeat(43),posts=[],orders=[];
 let unread=true,workState='free';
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
  if(path==='/api/quotes')json={links:['Anna','Olga','Иван'].map((clientName,i)=>({clientName,id:String(i),calculationId:'calc'+i,createdAt:100,
   expiresAt:4000000000,totalAmount:4500,...(i===1?{}:{decision:i===2?'interested':posts[0].decision,respondedAt:200})}))};
  const params=new URL(req.url()).searchParams;
  if(path==='/api/quotes'){
   json.links[0].unread=Number(unread);
   Object.assign(json.links[0],{workState,mine:workState!=='free',workRevision:'test'});
   if(params.get('inbox')==='unread')json.links=json.links.filter(link=>link.unread);
   const filter=params.get('work');
   if(filter)json.links=json.links.filter(link=>filter==='mine'?link.mine&&link.workState==='busy':link.workState===filter);
   if(params.get('inbox')==='summary')json={unread:Number(unread),free:Number(workState==='free'),mine:Number(workState==='busy')};
   if(req.method()==='PATCH'){
    const patch=req.postDataJSON();
    if(patch.companyId==='a'&&patch.linkId==='0'){
     if(patch.action)workState=patch.action==='release'?'free':patch.action==='finish'?'done':'busy';
     else unread=!patch.read;
    }
    json={ok:true,revision:'test'};
   }
  }
  const id=params.get('responseFor');
  if(path==='/api/quotes'&&id)json={estimate:{linkId:id,id:'calc'+id,customerId:'client'+id,
   client:id==='2'?'Иван':'Anna',decision:id==='2'?'interested':'changes',type:'regular',area:63,
   rooms:3,baths:2,windowsCount:2,extraKeys:['windows'],total:4500,createdAt:100}};
  if(path==='/api/orders'&&req.method()==='POST')orders.push(req.postDataJSON());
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
 await expect(page.locator('#goToReplies')).toContainText('Новые ответы на сметы: 1');
 await page.click('#goToReplies');
 await expect(page.locator('#quoteLinksList .record')).toHaveCount(1);
 await page.getByText('Взять в работу',{exact:true}).click();
 await expect(page.locator('#quoteLinksList')).toContainText('В работе · вы');
 await page.click('#myQuoteTasks');
 await expect(page.locator('#quoteWork')).toHaveValue('mine');
 await expect(page.locator('#unreadQuotes')).toHaveAttribute('aria-pressed','false');
 await page.getByText('Завершить обработку',{exact:true}).click();
 await expect(page.locator('#quoteLinksList')).toContainText('Нет ответов с выбранным статусом');
 await expect(page.locator('#myQuoteTasks')).toBeHidden();
 await page.selectOption('#quoteWork','done');
 await expect(page.locator('#quoteLinksList')).toContainText('Обработан · вы');
 await page.click('#quoteReset');
 await page.getByText('Вернуть в работу',{exact:true}).click();
 await page.getByText('Освободить',{exact:true}).click();
 await expect(page.locator('#quoteLinksList')).toContainText('Ответ свободен');
 await page.click('#freeQuoteTasks');
 await expect(page.locator('#quoteWork')).toHaveValue('free');
 await expect(page.locator('#quoteLinksList .record')).toHaveCount(1);
 await page.click('#goToReplies');
 await page.getByText('Отметить прочитанным',{exact:true}).click();
 await expect(page.locator('#quoteLinksList')).toContainText('Нет непрочитанных ответов');
 await expect(page.locator('#replyAlert')).toBeHidden();
 await page.click('#unreadQuotes');
 await page.getByText('Вернуть в непрочитанные',{exact:true}).click();
 await expect(page.locator('#replyAlert')).toBeVisible();
 await page.click('#refreshQuoteReplies');
 await expect(page.locator('#quoteLinksList')).toContainText('Нужны изменения');
 await page.selectOption('#quoteDecision','changes');
 await expect(page.locator('#quoteLinksList .record:visible')).toHaveCount(1);
 await expect(page.locator('#quoteLinksList .record:visible')).toContainText('Anna');
 await page.selectOption('#quoteDecision','pending');
 await expect(page.locator('#quoteLinksList .record:visible')).toContainText('Olga');
 await page.click('#quoteReset');
 await expect(page.locator('#quoteLinksList .record:visible')).toHaveCount(3);
 const links=page.locator('#quoteLinksList');
 await expect(links.getByText('Подготовить заказ')).toHaveCount(1);
 await expect(links.getByText('Изменить расчёт')).toHaveCount(1);
 page.once('dialog',dialog=>dialog.accept());
 await links.getByText('Изменить расчёт').click();
 await expect(page.locator('#area')).toHaveValue('63');
 await expect(page.locator('#windowsCount')).toHaveValue('2');
 await expect(page.locator('#client')).toHaveValue('Anna');
 await page.click('#menuToggle');
 await page.click('[data-page=history]');
 await links.getByText('Подготовить заказ').click();
 await expect(page.locator('#orderCustomerLabel')).toContainText('Иван');
 await expect(page.locator('#orderSourceNote')).toContainText(/4\s*500/);
 expect(orders).toHaveLength(0);
 await page.click('#createOrder');
 await expect.poll(()=>orders.length).toBe(1);
 expect(orders[0]).toMatchObject({calculationId:'calc2',customerId:'client2',checkActiveOrder:true});
});
