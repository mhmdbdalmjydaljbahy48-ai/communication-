// انشره من script.google.com ← Deploy ← Web app (Execute as: Me ، Access: Anyone)
const KEY = 'غيّر-هذا-لمفتاح-سري-طويل';
function doPost(e) {
  const d = JSON.parse(e.postData.contents);
  if (d.key !== KEY) return ContentService.createTextOutput('no');
  MailApp.sendEmail(d.to, 'رمز التأكيد - تواصل', 'رمز التأكيد: ' + d.code + '\nصالح 10 دقائق.');
  return ContentService.createTextOutput('ok');
}
