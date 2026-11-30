import test from 'node:test';
import assert from 'node:assert/strict';
import { srtToTw, titleSimilarity, toTw, ytDesc, ytTags, ytTitle } from '../src/ytsync/text.mjs';

test('按台湾用词转换并按字符限制标题和简介', () => {
  assert.equal(toTw('视频、软件、信息'), '影片、軟體、資訊');
  assert.equal(ytTitle(' <视频>\n 软件 '), '影片 軟體');
  assert.equal(ytTitle('💡'.repeat(101)), '💡'.repeat(100));
  assert.equal(ytDesc('软件<>', { footer: '信息', biliUrl: 'https://www.bilibili.com/' }),
    '軟體\n\nhttps://www.bilibili.com/\n\n資訊');
  assert.equal([...ytDesc('💡'.repeat(5001))].length, 5000);
  const withFooter = ytDesc('💡'.repeat(5000), { footer: '信息' });
  assert.equal([...withFooter].length, 5000);
  assert.ok(withFooter.endsWith('\n\n資訊'));
});

test('关键词标签优先、转繁去重，包含逗号的总长度受限', () => {
  assert.deepEqual(ytTags({ biliTags: ['软件', 'AI', '資訊'], title: '视频｜信息|软体、OpenBot，ai 工具' }),
    ['軟體', 'AI', '資訊', '影片', 'OpenBot', 'ai 工具']);
  assert.deepEqual(ytTags({ biliTags: ['💡'.repeat(251), 'AI', '软件', '视频'] }, { max: 5 }), ['AI', '軟體']);
  const tags = ytTags({ biliTags: Array.from({ length: 300 }, (_, i) => `tag-${i}`) });
  assert.ok(tags.join(',').length <= 500);
});

test('保留标题整段中的空格和数字，过滤孤立数字、符号和单字', () => {
  assert.deepEqual(ytTags({
    biliTags: ['复盘', 'Claude Ultra', '20', '１２３', '3.5', '++', '💡🔥', '片'],
    title: '升级 Claude Ultra 20 分钟被封，3 小时申诉解封｜完整复盘 + 5 条防封经验:软件：资讯|AI 工具、+ ,5',
  }), ['復盤', 'Claude Ultra', '升級 Claude Ultra 20 分鐘被封', '3 小時申訴解封', '完整復盤 + 5 條防封經驗', '軟體', '資訊', 'AI 工具']);
});

test('SRT 保留 BOM、空白、序号、时间轴及各行换行，仅转换字幕行', () => {
  const clocks = ' 00:00:01,001 --> 00:00:03,499 X1:1';
  const input = `\uFEFF 01\r\n${clocks}\r\n视频 软件\n信息\r\n\r\n2\n00:00:05,000 --> 00:00:06,000\n这里\n`;
  assert.equal(srtToTw(input), input.replace('视频 软件', '影片 軟體').replace('信息', '資訊').replace('这里', '這裡'));
  for (const s of ['', '<html>oops</html>', '1\n视频', '1\n00:00:03,000 --> 00:00:01,000\n文字', `1\n${clocks}\n`]) {
    assert.throws(() => srtToTw(s), /SRT/);
  }
});

test('标题 Dice 比较忽略作者台账前缀、标点及 SEO 后缀', () => {
  assert.equal(titleSimilarity('口播视频：我的软件！', '我的軟體｜视频 AI'), 1);
  assert.equal(titleSimilarity('AAAA', 'AAAB'), 2 / 3);
  assert.equal(titleSimilarity('视频软件', '猫咪'), 0);
});
