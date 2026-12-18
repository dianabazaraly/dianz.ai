require('dotenv').config();
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { GoogleGenAI } = require('@google/genai');
let gemini = null;
const app = express();
const port = Number(process.env.PORT || 3000);
const secret = process.env.JWT_SECRET || 'replace-this-development-secret-before-deploying';
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'dianz.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'student', state_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS modules(id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS lessons(id INTEGER PRIMARY KEY, module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE, title TEXT NOT NULL, duration INTEGER NOT NULL DEFAULT 8, position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS prompt_entries(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS quiz_questions(id INTEGER PRIMARY KEY, module_id INTEGER REFERENCES modules(id) ON DELETE SET NULL, question TEXT NOT NULL, options_json TEXT NOT NULL, answer_index INTEGER NOT NULL, explanation TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS quiz_results(id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, quiz_id TEXT NOT NULL, score INTEGER NOT NULL, total INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS portfolio_items(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS chat_messages(id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, message TEXT NOT NULL, answer TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
`);
const htmlSource = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const moduleLiteral = htmlSource.match(/(?:const|let) MODULES\s*=\s*(\[[\s\S]*?\]);\s*const FREE/);
if (!moduleLiteral) throw new Error('Курс модульдерінің бастапқы деректері табылмады.');
const courseSeeds = Function(`return ${moduleLiteral[1]}`)();
const moduleByPosition = db.prepare('SELECT * FROM modules WHERE position=?');
const addModule = db.prepare('INSERT INTO modules(title,description,position) VALUES(?,?,?)');
const fixModule = db.prepare('UPDATE modules SET title=?,description=CASE WHEN description=\'\' THEN ? ELSE description END WHERE id=?');
const countLessons = db.prepare('SELECT COUNT(*) AS n FROM lessons WHERE module_id=?');
const addLesson = db.prepare('INSERT INTO lessons(module_id,title,duration,position) VALUES(?,?,?,?)');
courseSeeds.forEach((seed, i) => {
  let module = moduleByPosition.get(i + 1);
  if (!module) { addModule.run(seed.t, seed.res || '', i + 1); module = moduleByPosition.get(i + 1); }
  else if (/[РС][А-я]/.test(module.title)) fixModule.run(seed.t, seed.res || '', module.id);
  else if (!module.description) db.prepare('UPDATE modules SET description=? WHERE id=?').run(seed.res || '', module.id);
  if (countLessons.get(module.id).n === 0) seed.lessons.forEach(([title, duration], j) => addLesson.run(module.id, title, duration, j + 1));
});
if (db.prepare('SELECT COUNT(*) AS n FROM quiz_questions').get().n === 0) {
  const questions = [
    [1,'Сапалы өнім промптының негізгі бөліктері қандай?',['Тек өнімнің атауы','Субъект, әрекет, жарық және камера қозғалысы','Ұзындық пен эмодзи саны'],1,'Нақты промпт көріністегі нысанды, әрекетті және визуалды шарттарды айқындайды.'],
    [1,'Higgsfield-та камера қозғалысын не үшін сипаттаймыз?',['Кадрдың қозғалыс бағыты мен әсерін басқару үшін','Файл атауын өзгерту үшін','Аккаунт ашу үшін'],0,'Камера нұсқауы көріністің динамикасы мен кадрлауын басқарады.'],
    [2,'Негатив промпттың міндеті қандай?',['Қажет емес белгілерді азайту','Видео ұзақтығын арттыру','Дайын видеоны жүктеу'],0,'Негатив промпт модельге болдырмау керек элементтерді көрсетеді.'],
    [2,'Промптта жарықты сипаттау неге пайдалы?',['Көріністің атмосферасы мен өнімнің оқылымдылығын анықтау','Серверді қосу','Нәтижені автоматты жариялау'],0,'Жарық сипаттамасы кадрдың көңіл күйі мен нысанның көрінуіне әсер етеді.'],
    [3,'Image-to-video үдерісінде кіріс ретінде не қолданылады?',['Бастапқы сурет пен қозғалыс нұсқауы','Тек email мекенжайы','Дерекқор кестесі'],0,'Image-to-video бастапқы кадрға қозғалыс беруге мүмкіндік береді.'],
    [3,'Өнімнің 360° ролигінде не маңызды?',['Өнімді тұрақты көрсетіп, айналу қозғалысын нақты беру','Кадрды кездейсоқ ауыстыру','Дыбысты міндетті түрде өшіру'],0,'Тұрақты кадрлау өнімнің пішіні мен бөлшектерін түсінуге көмектеседі.'],
    [4,'Кинематографиялық промптқа қайсысы жатады?',['Камера, объектив, жарық және кадрлау нұсқауы','Тек файл өлшемі','Пайдаланушы рөлі'],0,'Камера мен жарық нұсқауы визуал стилін нақтылайды.'],
    [5,'AI кейіпкерін тұрақты ұстауға не көмектеседі?',['Бет әлпеті, киім және стильді қайталап сипаттау','Промптты әр жолы мүлдем өзгерту','Тек видеоны қысқарту'],0,'Тұрақты сипаттамалар кейіпкердің танымал белгілерін сақтауға көмектеседі.'],
    [6,'Портфолионың негізгі мақсаты қандай?',['Жұмыстарды жинақтап, дағдыны көрсету','Құпиясөзді сақтау','API кілтін жариялау'],0,'Портфолио орындалған жобаларды таныстыруға арналған.']
  ];
  const put = db.prepare('INSERT INTO quiz_questions(module_id,question,options_json,answer_index,explanation) VALUES(?,?,?,?,?)');
  questions.forEach(([position, question, options, answer, explanation]) => put.run(moduleByPosition.get(position)?.id || null, question, JSON.stringify(options), answer, explanation));
}
app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));
const safeUser = row => ({ id: row.id, name: row.name, email: row.email, role: row.role });
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try { req.user = jwt.verify(token, secret); next(); }
  catch { res.status(401).json({ error: 'Р–ТЇР№РµРіРµ РєС–СЂС–ТЈС–Р·.' }); }
}
function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Р‘Т±Р» У™СЂРµРєРµС‚ У™РєС–РјС€С–РіРµ Т“Р°РЅР° Т›РѕР»Р¶РµС‚С–РјРґС–.' });
  next();
}
function issue(row) { return { token: jwt.sign(safeUser(row), secret, { expiresIn: '7d' }), ...safeUser(row), state: JSON.parse(row.state_json || '{}') }; }
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'dianz.ai', database: 'sqlite' }));
app.post('/api/register', async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 8) return res.status(400).json({ error: 'Атыңызды, дұрыс email және кемінде 8 таңбалы құпиясөзді енгізіңіз.' });
  try {
    const role = email.toLowerCase() === (process.env.ADMIN_EMAIL || '').toLowerCase() ? 'admin' : 'student';
    const info = db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)').run(name.trim(), email.toLowerCase(), await bcrypt.hash(password, 12), role);
    res.status(201).json(issue(db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid)));
  } catch { res.status(409).json({ error: 'Бұл email бұрын тіркелген. Кіру бетіне өтіңіз немесе басқа email қолданыңыз.' }); }
});
app.post('/api/login', async (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE email=?').get(String(req.body?.email || '').toLowerCase());
  if (!row || !(await bcrypt.compare(req.body?.password || '', row.password_hash))) return res.status(401).json({ error: 'Email немесе құпиясөз қате. Қайта тексеріп көріңіз.' });
  if (row.email === (process.env.ADMIN_EMAIL || '').toLowerCase() && row.role !== 'admin') db.prepare("UPDATE users SET role='admin' WHERE id=?").run(row.id);
  res.json(issue(db.prepare('SELECT * FROM users WHERE id=?').get(row.id)));
});
app.get('/api/state', auth, (req, res) => res.json(JSON.parse(db.prepare('SELECT state_json FROM users WHERE id=?').get(req.user.id)?.state_json || '{}')));
app.put('/api/state', auth, (req, res) => {
  const state = req.body || {};
  const allowed = { plan: state.plan || null, paid: Boolean(state.paid), done: Array.isArray(state.done) ? state.done : [], portfolio: Array.isArray(state.portfolio) ? state.portfolio : [], billing: state.billing || 'once' };
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET state_json=? WHERE id=?').run(JSON.stringify(allowed), req.user.id);
    db.prepare('DELETE FROM portfolio_items WHERE user_id=?').run(req.user.id);
    const addPortfolio = db.prepare('INSERT INTO portfolio_items(user_id,title) VALUES(?,?)');
    [...new Set(allowed.portfolio.map(x => String(x).trim()).filter(Boolean))].forEach(title => addPortfolio.run(req.user.id, title));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  res.json({ ok: true, state: allowed });
});
app.get('/api/course', (_req, res) => {
  const modules = db.prepare('SELECT * FROM modules ORDER BY position').all();
  res.json(modules.map((module, index) => ({
    id: module.id, title: module.title, description: module.description, position: index + 1,
    lessons: db.prepare('SELECT id,title,duration,position FROM lessons WHERE module_id=? ORDER BY position,id').all(module.id)
  })));
});
app.get('/api/prompts', auth, (req, res) => res.json(db.prepare('SELECT id,title,body,category,created_at FROM prompt_entries WHERE user_id=? ORDER BY id DESC').all(req.user.id)));
app.post('/api/prompts', auth, (req, res) => {
  const { title, body = '', category = '' } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'РўР°Т›С‹СЂС‹Рї Р±РѕСЃ Р±РѕР»РјР°СѓС‹ РєРµСЂРµРє.' });
  const info = db.prepare('INSERT INTO prompt_entries(user_id,title,body,category) VALUES(?,?,?,?)').run(req.user.id, title.trim(), body, category);
  res.status(201).json(db.prepare('SELECT * FROM prompt_entries WHERE id=?').get(info.lastInsertRowid));
});
app.put('/api/prompts/:id', auth, (req, res) => {
  const row = db.prepare('SELECT * FROM prompt_entries WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Р–Р°Р·Р±Р° С‚Р°Р±С‹Р»РјР°РґС‹.' });
  db.prepare('UPDATE prompt_entries SET title=?,body=?,category=? WHERE id=?').run((req.body.title || row.title).trim(), req.body.body ?? row.body, req.body.category ?? row.category, row.id);
  res.json(db.prepare('SELECT * FROM prompt_entries WHERE id=?').get(row.id));
});
app.delete('/api/prompts/:id', auth, (req, res) => {
  const info = db.prepare('DELETE FROM prompt_entries WHERE id=? AND user_id=?').run(req.params.id, req.user.id);
  res.status(info.changes ? 200 : 404).json({ ok: Boolean(info.changes) });
});
app.get('/api/quiz/questions', (req, res) => {
  const limit = Math.min(10, Math.max(1, Number(req.query.limit) || 5));
  const questions = db.prepare('SELECT id,module_id,question,options_json,explanation FROM quiz_questions ORDER BY RANDOM() LIMIT ?').all(limit);
  res.json(questions.map(q => ({ id:q.id, moduleId:q.module_id, question:q.question, options:JSON.parse(q.options_json), explanation:q.explanation })));
});
app.post('/api/quiz/submit', (req, res) => {
  const { answers, quizId = 'higgsfield-practice' } = req.body || {};
  if (!Array.isArray(answers) || !answers.length || answers.length > 10 || answers.some(a => !Number.isInteger(Number(a.questionId)) || !Number.isInteger(Number(a.answerIndex))) || new Set(answers.map(a => Number(a.questionId))).size !== answers.length) return res.status(400).json({ error: 'Жауаптары бар тест тізімі қажет; бір сұрақты қайталап жіберуге болмайды.' });
  const getQuestion = db.prepare('SELECT id,options_json,answer_index,explanation FROM quiz_questions WHERE id=?');
  const evaluated = answers.map(a => {
    const q = getQuestion.get(Number(a.questionId));
    if (!q) return null;
    const options = JSON.parse(q.options_json), selected = Number(a.answerIndex);
    return { questionId:q.id, correct:selected === q.answer_index, selected, answerIndex:q.answer_index, explanation:q.explanation, correctAnswer:options[q.answer_index] };
  });
  if (evaluated.some(x => !x)) return res.status(400).json({ error: 'Тест сұрағы табылмады. Бетті жаңартып көріңіз.' });
  const score = evaluated.filter(x => x.correct).length, total = evaluated.length;
  let userId = null;
  try { const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); userId = jwt.verify(token, secret).id; } catch {}
  const result = db.prepare('INSERT INTO quiz_results(user_id,quiz_id,score,total) VALUES(?,?,?,?)').run(userId, quizId, score, total);
  res.status(201).json({ id: result.lastInsertRowid, score, total, answers:evaluated });
});
app.post('/api/chat', async (req, res) => {
  const message = String(req.body?.message || '').trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: 'РЎТ±СЂР°Т›С‚С‹ Р¶Р°Р·С‹ТЈС‹Р·.' });

  let userId = null;
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\\s+/i, '');
    userId = jwt.verify(token, secret).id;
  } catch {}

  if (!process.env.GEMINI_API_KEY) {
    const q = message.toLowerCase();
    const answer = /С‚С–СЂРєРµР»|РєС–СЂСѓ|Р°РєРєР°СѓРЅС‚/.test(q) ? 'РўС–СЂРєРµР»Сѓ Р±Р°С‚С‹СЂРјР°СЃС‹РЅ Р±Р°СЃС‹ТЈС‹Р·. РђРєРєР°СѓРЅС‚РїРµРЅ РєС–СЂСЃРµТЈС–Р·, РѕТ›Сѓ РїСЂРѕРіСЂРµСЃС– СЃР°Т›С‚Р°Р»Р°РґС‹.'
      : /СЃР°Р±Р°Т›|РјРѕРґСѓР»|Р±Р°Т“РґР°СЂР»Р°РјР°/.test(q) ? 'Р‘Р°Т“РґР°СЂР»Р°РјР°РґР° 6 РјРѕРґСѓР»СЊ Р¶У™РЅРµ 24 Т›С‹СЃТ›Р° СЃР°Р±Р°Т› Р±Р°СЂ. РђР»РґС‹РјРµРЅ С‚РµРіС–РЅ РєС–СЂС–СЃРїРµ СЃР°Р±Р°Т“С‹РЅ РєУ©СЂРµ Р°Р»Р°СЃС‹Р·.'
      : /РїСЂРѕРјРїС‚|СЃТ±СЂР°Сѓ/.test(q) ? 'Р–Р°Т›СЃС‹ РїСЂРѕРјРїС‚С‚Р° СЃСѓР±СЉРµРєС‚, У™СЂРµРєРµС‚, РѕСЂС‚Р°, Р¶Р°СЂС‹Т›, РєР°РјРµСЂР° Т›РѕР·Т“Р°Р»С‹СЃС‹ Р¶У™РЅРµ СЃС‚РёР»СЊ РєУ©СЂСЃРµС‚С–Р»РµРґС–.'
      : 'РњРµРЅ dianz.ai РєСѓСЂСЃС‹РЅС‹ТЈ AI РєУ©РјРµРєС€С–СЃС–РјС–РЅ. РЎР°Р±Р°Т›, РјРѕРґСѓР»СЊ, РїСЂРѕРјРїС‚, С‚С–СЂРєРµР»Сѓ РЅРµРјРµСЃРµ С‚Р°СЂРёС„ Р¶Р°Р№Р»С‹ СЃТ±СЂР°ТЈС‹Р·.';
    db.prepare('INSERT INTO chat_messages(user_id,message,answer) VALUES(?,?,?)').run(userId, message, answer);
    return res.json({ answer, provider: 'fallback' });
  }

  try {
    if (!gemini) gemini = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await gemini.models.generateContent({
      model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      contents: message,
      config: {
        systemInstruction: 'Сен dianz.ai Higgsfield AI контент курсының қазақша көмекшісісің. Әдепті, қысқа әрі түсінікті жауап бер. Курс, сабақ, промпт жазу, Higgsfield және оқу тапсырмалары туралы көмектес. Басқа тақырыпта қысқаша жауап беріп, курс тақырыбына бағытта. Құпия деректерді сұрама.',
        maxOutputTokens: 350,
        thinkingConfig: { thinkingLevel: 'low' }
      }
    }, { timeout_ms: 45000, retries: { strategy: 'none' } });
    const answer = response.text?.trim();
    if (!answer) return res.status(502).json({ error: 'Gemini-РґРµРЅ Р±РѕСЃ Р¶Р°СѓР°Рї РєРµР»РґС–. ТљР°Р№С‚Р°Р»Р°Рї РєУ©СЂС–ТЈС–Р·.' });
    db.prepare('INSERT INTO chat_messages(user_id,message,answer) VALUES(?,?,?)').run(userId, message, answer);
    res.json({ answer, provider: 'gemini' });
  } catch (error) {
    const status = Number(error.status || 0);
    const code = String(error.code || error.statusText || '');
    const rawMessage = String(error.message || '');
    const safeMessage = process.env.GEMINI_API_KEY ? rawMessage.split(process.env.GEMINI_API_KEY).join('[REDACTED]') : rawMessage;
    console.error('Gemini API қатесі:', status || error.name || 'unknown', code, safeMessage.slice(0, 240));
    if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID/i.test(rawMessage)) {
      return res.status(502).json({ error: 'Gemini API кілті жарамсыз немесе шектелген. Google AI Studio-дан кілтті тексеріңіз.' });
    }
    if (status === 404) {
      return res.status(502).json({ error: 'Gemini моделі қолжетімсіз. .env ішіндегі GEMINI_MODEL атауын тексеріңіз.' });
    }
    if (status === 429) {
      return res.status(429).json({ error: 'Gemini API квотасы немесе сұрау лимиті бітті. Google AI Studio-дағы Usage бөлімін тексеріңіз.' });
    }
    if (status === 503) {
      return res.status(503).json({ error: 'Gemini серверіне сұраныс көп болып тұр. Біраздан кейін қайталап көріңіз.' });
    }
    res.status(502).json({ error: 'Gemini сервисіне қосыла алмады. Сервер журналындағы қатені тексеріңіз.' });
  }

});
app.get('/api/admin/overview', auth, admin, (_req, res) => {
  const users = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN role='student' THEN 1 ELSE 0 END) AS students, SUM(CASE WHEN role='admin' THEN 1 ELSE 0 END) AS admins FROM users").get();
  const course = db.prepare('SELECT COUNT(*) AS modules, COALESCE(SUM((SELECT COUNT(*) FROM lessons WHERE lessons.module_id=modules.id)),0) AS lessons FROM modules').get();
  const quiz = db.prepare('SELECT COUNT(*) AS attempts, COALESCE(ROUND(AVG(score*100.0/total)),0) AS average FROM quiz_results WHERE total>0').get();
  const chats = db.prepare('SELECT COUNT(*) AS total FROM chat_messages').get();
  res.json({users:users.total||0,students:users.students||0,admins:users.admins||0,modules:course.modules||0,lessons:course.lessons||0,quizAttempts:quiz.attempts||0,averageScore:quiz.average||0,chatQuestions:chats.total||0});
});
app.get('/api/admin/users', auth, admin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const role = ['student','admin'].includes(req.query.role) ? req.query.role : '';
  const where = [], params = [];
  if (q) { where.push('(name LIKE ? OR email LIKE ?)'); params.push('%'+q+'%','%'+q+'%'); }
  if (role) { where.push('role=?'); params.push(role); }
  const sql = 'SELECT id,name,email,role,created_at FROM users'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY created_at DESC LIMIT 200';
  res.json(db.prepare(sql).all(...params));
});
app.patch('/api/admin/users/:id/role', auth, admin, (req, res) => {
  const nextRole = req.body?.role;
  if (!['student','admin'].includes(nextRole)) return res.status(400).json({ error: 'Рөл дұрыс таңдалмаған.' });
  const user = db.prepare('SELECT id,name,email,role FROM users WHERE id=?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Пайдаланушы табылмады.' });
  if (user.id === req.user.id && nextRole !== 'admin') return res.status(400).json({ error: 'Өз әкімші рөліңізді алып тастай алмайсыз.' });
  if (user.role === 'admin' && nextRole !== 'admin' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n <= 1) return res.status(400).json({ error: 'Жүйеде кемінде бір әкімші қалуы керек.' });
  db.prepare('UPDATE users SET role=? WHERE id=?').run(nextRole,user.id);
  res.json(db.prepare('SELECT id,name,email,role FROM users WHERE id=?').get(user.id));
});
app.get('/api/admin/quiz-results', auth, admin, (req, res) => {
  const limit = Math.min(100,Math.max(1,Number(req.query.limit)||50));
  res.json(db.prepare('SELECT qr.id,qr.quiz_id,qr.score,qr.total,qr.created_at,u.name,u.email FROM quiz_results qr LEFT JOIN users u ON u.id=qr.user_id ORDER BY qr.created_at DESC LIMIT ?').all(limit));
});
app.get('/api/admin/activity', auth, admin, (_req, res) => {
  const chats = db.prepare('SELECT c.id,c.message,c.answer,c.created_at,u.name,u.email FROM chat_messages c LEFT JOIN users u ON u.id=c.user_id ORDER BY c.id DESC LIMIT 100').all();
  const portfolio = db.prepare('SELECT p.id,p.title,p.created_at,u.name,u.email FROM portfolio_items p LEFT JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 100').all();
  const users = db.prepare('SELECT id,name,email,role,created_at,state_json FROM users ORDER BY created_at DESC LIMIT 200').all().map(u=>{let state={};try{state=JSON.parse(u.state_json||'{}')}catch{};return{id:u.id,name:u.name,email:u.email,role:u.role,created_at:u.created_at,plan:state.plan||'—',paid:Boolean(state.paid),completedLessons:Array.isArray(state.done)?state.done.length:0}});
  res.json({chats,portfolio,users});
});
app.delete('/api/admin/portfolio/:id', auth, admin, (req,res)=>{
  const row=db.prepare('SELECT * FROM portfolio_items WHERE id=?').get(req.params.id);if(!row)return res.json({ok:false});
  db.exec('BEGIN');try{db.prepare('DELETE FROM portfolio_items WHERE id=?').run(row.id);const user=db.prepare('SELECT state_json FROM users WHERE id=?').get(row.user_id);if(user){let state={};try{state=JSON.parse(user.state_json||'{}')}catch{};state.portfolio=(state.portfolio||[]).filter(t=>t!==row.title);db.prepare('UPDATE users SET state_json=? WHERE id=?').run(JSON.stringify(state),row.user_id)}db.exec('COMMIT');res.json({ok:true})}catch(error){db.exec('ROLLBACK');throw error}
});
app.get('/api/admin/lessons', auth, admin, (req,res)=>{
  const moduleId=Number(req.query.moduleId)||0;
  res.json(moduleId?db.prepare('SELECT l.*,m.title AS module_title FROM lessons l JOIN modules m ON m.id=l.module_id WHERE l.module_id=? ORDER BY l.position,l.id').all(moduleId):db.prepare('SELECT l.*,m.title AS module_title FROM lessons l JOIN modules m ON m.id=l.module_id ORDER BY m.position,l.position,l.id').all());
});
app.post('/api/admin/lessons', auth, admin, (req,res)=>{
  const {moduleId,title,duration=8,position}=req.body||{};
  if(!Number.isInteger(Number(moduleId))||!title?.trim()||!Number.isInteger(Number(duration))||Number(duration)<1)return res.status(400).json({error:'Модульді, сабақ атауын және минутын дұрыс толтырыңыз.'});
  const pos=Number.isInteger(Number(position))?Number(position):((db.prepare('SELECT MAX(position) AS n FROM lessons WHERE module_id=?').get(Number(moduleId)).n||0)+1);
  const r=db.prepare('INSERT INTO lessons(module_id,title,duration,position) VALUES(?,?,?,?)').run(Number(moduleId),title.trim(),Number(duration),pos);
  res.status(201).json(db.prepare('SELECT * FROM lessons WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/admin/lessons/:id', auth, admin, (req,res)=>{
  const old=db.prepare('SELECT * FROM lessons WHERE id=?').get(req.params.id);if(!old)return res.status(404).json({error:'Сабақ табылмады.'});
  const title=String(req.body?.title??old.title).trim(),duration=Number(req.body?.duration??old.duration),moduleId=Number(req.body?.moduleId??old.module_id),position=Number(req.body?.position??old.position);
  if(!title||duration<1||!Number.isInteger(duration)||!db.prepare('SELECT id FROM modules WHERE id=?').get(moduleId))return res.status(400).json({error:'Сабақ деректері дұрыс емес.'});
  db.prepare('UPDATE lessons SET module_id=?,title=?,duration=?,position=? WHERE id=?').run(moduleId,title,duration,position,old.id);res.json(db.prepare('SELECT * FROM lessons WHERE id=?').get(old.id));
});
app.delete('/api/admin/lessons/:id', auth, admin, (req,res)=>res.json({ok:Boolean(db.prepare('DELETE FROM lessons WHERE id=?').run(req.params.id).changes)}));
app.get('/api/admin/questions', auth, admin, (_req,res)=>res.json(db.prepare('SELECT q.*,m.title AS module_title FROM quiz_questions q LEFT JOIN modules m ON m.id=q.module_id ORDER BY q.id DESC').all().map(q=>({...q,options:JSON.parse(q.options_json)}))));
app.post('/api/admin/questions', auth, admin, (req,res)=>{
  const {moduleId=null,question,options,answerIndex,explanation=''}=req.body||{};
  if(!question?.trim()||!Array.isArray(options)||options.length<2||options.some(x=>!String(x).trim())||!Number.isInteger(answerIndex)||answerIndex<0||answerIndex>=options.length)return res.status(400).json({error:'Сұрақты, кемінде екі жауапты және дұрыс жауапты таңдаңыз.'});
  const r=db.prepare('INSERT INTO quiz_questions(module_id,question,options_json,answer_index,explanation) VALUES(?,?,?,?,?)').run(moduleId||null,question.trim(),JSON.stringify(options.map(String)),answerIndex,String(explanation));res.status(201).json({id:r.lastInsertRowid});
});
app.put('/api/admin/questions/:id', auth, admin, (req,res)=>{
  const old=db.prepare('SELECT * FROM quiz_questions WHERE id=?').get(req.params.id);if(!old)return res.status(404).json({error:'Сұрақ табылмады.'});
  const b=req.body||{},options=b.options??JSON.parse(old.options_json),question=String(b.question??old.question).trim(),answer=Number(b.answerIndex??old.answer_index);
  if(!question||!Array.isArray(options)||options.length<2||!Number.isInteger(answer)||answer<0||answer>=options.length)return res.status(400).json({error:'Сұрақ пен жауап нұсқаларын тексеріңіз.'});
  db.prepare('UPDATE quiz_questions SET module_id=?,question=?,options_json=?,answer_index=?,explanation=? WHERE id=?').run(b.moduleId??old.module_id,question,JSON.stringify(options),answer,b.explanation??old.explanation,old.id);res.json({ok:true});
});
app.delete('/api/admin/questions/:id', auth, admin, (req,res)=>res.json({ok:Boolean(db.prepare('DELETE FROM quiz_questions WHERE id=?').run(req.params.id).changes)}));
app.get('/api/admin/modules', auth, admin, (_req, res) => res.json(db.prepare('SELECT * FROM modules ORDER BY position').all()));
app.post('/api/admin/modules', auth, admin, (req, res) => {
  const { title, description = '', position } = req.body || {};
  if (!title?.trim() || !Number.isInteger(position)) return res.status(400).json({ error: 'Модуль атауы мен рет нөмірі қажет.' });
  const r = db.prepare('INSERT INTO modules(title,description,position) VALUES(?,?,?)').run(title.trim(), description, position);
  res.status(201).json(db.prepare('SELECT * FROM modules WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/admin/modules/:id', auth, admin, (req, res) => {
  const current = db.prepare('SELECT * FROM modules WHERE id=?').get(req.params.id);
  if (!current) return res.status(404).json({ error: 'РњРѕРґСѓР»СЊ С‚Р°Р±С‹Р»РјР°РґС‹.' });
  db.prepare('UPDATE modules SET title=?,description=?,position=? WHERE id=?').run(req.body.title || current.title, req.body.description ?? current.description, req.body.position ?? current.position, current.id);
  res.json(db.prepare('SELECT * FROM modules WHERE id=?').get(current.id));
});
app.delete('/api/admin/modules/:id', auth, admin, (req, res) => res.json({ ok: Boolean(db.prepare('DELETE FROM modules WHERE id=?').run(req.params.id).changes) }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.listen(port, () => console.log(`dianz.ai СЃРµСЂРІРµСЂС– http://localhost:${port}`));

