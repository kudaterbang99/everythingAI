const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ENV_PATH = path.join(__dirname, '.env');
const EXAMPLE_PATH = path.join(__dirname, '.env.example');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q, def = '') => new Promise((resolve) => {
    const label = def ? `${q} [${def}]: ` : `${q}: `;
    rl.question(label, (ans) => resolve(ans.trim() || def));
});

(async () => {
    console.log('\n🚀 Everything AI — Interactive Setup\n');
    if (fs.existsSync(ENV_PATH)) {
        const overwrite = await ask('.env already exists. Overwrite? (y/N)', 'N');
        if (!/^y/i.test(overwrite)) {
            console.log('Setup cancelled. Existing .env kept.');
            rl.close();
            return;
        }
    }

    const port = await ask('Server port', '3333');
    const pin = await ask('PWA unlock PIN', '123456');
    const baseUrl = await ask('OpenAI-compatible API Base URL (OpenAI / OpenRouter / Ollama / ZephRouter)', 'https://api.openai.com/v1');
    const apiKey = await ask('API Key (leave blank for local Ollama)', '');
    const model = await ask('Default Model ID', 'gpt-4o-mini');
    const geminiKey = await ask('Optional Gemini API Key (for Live Voice /ws-live)', '');
    const uploadDir = await ask('Optional YouTube upload ready folder', '');
    const chromeProfile = await ask('Optional Chrome profile directory (e.g. Default or Profile 1)', 'Default');

    let envText = fs.existsSync(EXAMPLE_PATH) ? fs.readFileSync(EXAMPLE_PATH, 'utf8') : '';
    const setVar = (k, v) => {
        const re = new RegExp(`^#?\\s*${k}=.*$`, 'm');
        if (re.test(envText)) envText = envText.replace(re, `${k}=${v}`);
        else envText += `\n${k}=${v}`;
    };

    setVar('PORT', port);
    setVar('JARVIS_PIN', pin);
    setVar('DEEPSEEK_BASE_URL', baseUrl);
    setVar('DEEPSEEK_API_KEY', apiKey);
    setVar('DEEPSEEK_MODEL', model);
    setVar('ZEPH_VISION_MODEL', model);
    if (geminiKey) setVar('GEMINI_API_KEY', geminiKey);
    if (uploadDir) setVar('UPLOAD_READY_DIR', uploadDir);
    if (chromeProfile) setVar('CHROME_PROFILE_DIR', chromeProfile);

    fs.writeFileSync(ENV_PATH, envText.trim() + '\n', 'utf8');
    console.log('\n✅ Saved .env! Run `npm start` (or double-click start.bat on Windows) to launch.\n');
    rl.close();
})();
