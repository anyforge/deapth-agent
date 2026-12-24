export type Lang = 'en' | 'zh'
const DICT: Record<Lang, Record<string, string>> = {
  en: {
    newSession: 'New session',
    launchStarting: 'Starting Deapth gateway…', launchConnecting: 'Connecting to gateway…', launchError: 'Could not start Deapth', launchTip: 'Sessions, skills, memory and files stay on this machine.',
    welcomeTitle: 'What should we work on?', welcomeSub: 'Ask a question, point at files with @, or run a command with /.',
    try1: 'Summarize this project', try2: 'Research a topic with sources', try3: 'Inspect and fix a bug',
    steerPlaceholder: 'Steer the running reply… (Enter to inject)',
    hintIdle: 'Enter send · Shift+Enter newline · / commands · @ files · ⌘K palette',
    hintBusy: 'Enter steer current reply · Esc stop · Shift+Enter newline', search: 'Search history…', conversations: 'CONVERSATIONS', pinned: 'PINNED', today: 'TODAY', yesterday: 'YESTERDAY',
    workspace: 'default workspace', profile: 'default profile', local: 'local', connected: 'Connected', connecting: 'Connecting to gateway…',
    failed: 'Gateway unavailable', retry: 'Retry', trace: 'Trace', preview: 'Preview', ask: 'Ask Deapth… type / for commands',
    send: 'Send', reask: 'Re-ask', voice: 'Voice input', attach: 'Attach files', reasoning: 'reasoning: medium', approval: 'ask', settings: 'Workbench / Settings',
    language: 'Language', theme: 'Theme', appearance: 'Appearance', noSessions: 'No sessions yet', noMatchingSessions: 'No matching sessions', emptyChat: 'Start a conversation with Deapth.', working: 'working',
    context: 'context', shortcuts: '? shortcuts', background: 'background task', inspector: 'Inspector', browser: 'Browser preview', files: 'Files',
    traceEmpty: 'No events yet — send a message to see the full trajectory.', close: 'Close', user: 'YOU', agent: 'DEAPTH', final: 'final', intermediate: 'intermediate',
    waitingFirstToken: 'Waiting for {model} first token',
    voiceListening: 'Listening…', voiceTranscribing: 'Transcribing…', voiceStop: 'Stop recording', voiceNoSpeech: 'No speech recognized', voiceDenied: 'Microphone unavailable: {error}', voiceFailed: 'Voice transcription failed: {error}',
    ready: 'ready',
    compTitle: 'Appearance & Settings', themeGraphite: 'Graphite', themeMidnight: 'Midnight', themePaper: 'Paper', themeTerminal: 'Terminal', english: 'English', chinese: '简体中文',
  },
  zh: {
    newSession: '新建会话',
    launchStarting: '正在启动 Deapth gateway…', launchConnecting: '正在连接 gateway…', launchError: 'Deapth 启动失败', launchTip: '会话、技能、记忆与文件都保存在本机。',
    welcomeTitle: '今天想做点什么？', welcomeSub: '直接提问，或用 @ 引用文件、用 / 执行命令。',
    try1: '总结这个项目', try2: '带来源调研一个主题', try3: '检查并修复一个问题',
    steerPlaceholder: '插话纠偏当前回复…（Enter 注入）',
    hintIdle: 'Enter 发送 · Shift+Enter 换行 · / 命令 · @ 文件 · ⌘K 命令面板',
    hintBusy: 'Enter 插话当前回复 · Esc 停止 · Shift+Enter 换行', search: '搜索历史…', conversations: '对话记录', pinned: '已指定', today: '今天', yesterday: '昨天',
    workspace: 'default workspace', profile: 'default profile', local: '本地', connected: '已连接', connecting: '正在连接 gateway…',
    failed: 'Gateway 不可用', retry: '重试', trace: '轨迹', preview: '预览', ask: '给 Deapth 发消息… 输入 / 查看命令',
    send: '发送', reask: '重新提问', voice: '语音输入', attach: '附件', reasoning: '思考强度: medium', approval: '审批: ask', settings: '工作台 / 设置',
    language: '语言', theme: '主题', appearance: '外观', noSessions: '暂无会话', noMatchingSessions: '没有匹配的会话', emptyChat: '开始与 Deapth 对话。', working: '运行中',
    context: '上下文', shortcuts: '? 快捷键', background: '后台任务', inspector: '检查器', browser: '浏览器预览', files: '文件',
    traceEmpty: '暂无事件——发送一条消息查看完整轨迹。', close: '关闭', user: '你', agent: 'DEAPTH', final: '最终', intermediate: '中间回复',
    waitingFirstToken: '等待 {model} 首 token',
    voiceListening: '正在聆听…', voiceTranscribing: '正在转写…', voiceStop: '停止录音', voiceNoSpeech: '没有识别到语音', voiceDenied: '麦克风不可用：{error}', voiceFailed: '语音转写失败：{error}',
    ready: '就绪',
    compTitle: '外观与设置', themeGraphite: 'Graphite', themeMidnight: 'Midnight', themePaper: 'Paper', themeTerminal: 'Terminal', english: 'English', chinese: '简体中文',
  },
}
const warned = new Set<string>()
export function t(lang: Lang, key: string): string {
  const raw = DICT[lang][key]
  if (raw !== undefined) return raw
  const en = DICT.en[key]
  if (en !== undefined) {
    if (lang !== 'en' && !warned.has(`${lang}:${key}`)) {
      warned.add(`${lang}:${key}`)
      try { if ((import.meta as any).env?.DEV) console.warn(`[i18n] missing ${lang} key: ${key} — falling back to en`) } catch { /* ignore */ }
    }
    return en
  }
  if (!warned.has(key)) { warned.add(key); try { if ((import.meta as any).env?.DEV) console.warn(`[i18n] missing key: ${key}`) } catch { /* ignore */ } }
  return key
}


// Playful live-status phrases (picked per turn; avoid recent repeats).
export const WORKING_PHRASES: Record<Lang, string[]> = {
  en: [
    // classic working / battle
    'Cooking…', 'On the case…', 'Battle mode…', 'Firing on all cylinders…', 'Brainstorming…', 'Rolling up sleeves…',
    'Digging in…', 'Crunching…', 'In the zone…', 'Full throttle…', 'Working the magic…', 'Connecting the dots…',
    'Chasing clues…', 'Piecing it together…', 'Lining things up…', 'Doing the heavy lifting…', 'Wrangling bits…',
    'Sorting the chaos…', 'Tuning the gears…', 'Hammering away…', 'Deep in thought…', 'Thinking hard…',
    'Plotting the course…', 'Herding pixels…', 'Consulting the oracle…', 'Shaking the magic 8-ball…', 'Brewing…',
    'Simmering…', 'Mixing the potion…', 'Running the numbers…', 'Checking the map…', 'Sharpening pencils…',
    'Warming up the brain…', 'Loading enthusiasm…', 'Assembling the pieces…', 'Tracking it down…', 'Turning knobs…',
    'Flipping switches…', 'Polishing ideas…', 'Going down the rabbit hole…', 'Untangling the wires…', 'Sparkling…',
    'Focused…', 'Locked in…', 'Momentum…', 'On it…', 'Busy bees…', 'Grinding gears…', 'Making moves…',
    'In motion…', 'Heads down…', 'Getting there…', 'Almost there…', 'Working wonders…', 'Bringing it together…',
    // more self-aware / self-deprecating
    'Pretending to know what I am doing…', 'Asking the hamster to run faster…', 'Negotiating with the CPU…',
    'Bribing the electrons…', 'Yelling at clouds…', 'Calculating at approximately human speed…',
    'Doing my best, honestly…', 'Winging it professionally…', 'Consulting my nonexistent notes…',
    'Pretending this was the plan all along…', 'Making it up as I go…', 'Staring intensely at the problem…',
    'Frowning thoughtfully at pixels…', 'Trying to look busy…', 'Looking smart for the audience…',
    'Fine-tuning the vibes…', 'Warming up the neural spaghetti…', 'Feeding the idea goblin…',
    'Convincing the server to cooperate…', 'Using 100% of my remaining brain cells…',
    'Borrowing brain cells from tomorrow…', 'Running on caffeine and optimism…',
    'Sipping imaginary coffee…', 'Reheating last night leftovers…', 'Microwaving a fresh thought…',
    'Buttering the toast before it drops…', 'Following the dusty breadcrumbs…',
    'Squinting at the fine print…', 'Reading the manual for once…', 'Turning it off and on again…',
    'Kicking the tires…', 'Poking it gently with a stick…', 'Giving it a stern talking-to…',
    'Whispering sweet nothings to the compiler…', 'Befriending the error messages…',
    'Apologizing to the linter in advance…', 'Rolling a wisdom check…', 'Consulting the magic conch…',
    'Counting on my fingers…', 'Using my inside voice…', 'Thinking louder than usual…',
    'Going full detective mode…', 'Putting on the thinking cap…', 'Straightening the virtual tie…',
    'Cracking my knuckles dramatically…', 'Doing a quick little warm-up stretch…',
    'Mentally rearranging the furniture…', 'Chasing the last marble around…',
    'Holding the thought carefully with both hands…', 'Tiptoeing through the edge cases…',
    'Bringing snacks to the long task…', 'Sprinting at a comfortable jog…',
    'Warming up the flux capacitor…', 'Shaking the Etch A Sketch…', 'Blowing on the cartridge…',
    'Unplugging it and plugging it back in…', 'Asking the internet nicely…', 'Cross-checking my vibes…',
    'Double-checking the double-check…', 'Triple-checking the obvious…', 'Pretending to be a smart fridge…',
    'Dusting off the crystal ball…', 'Refilling the idea tank…', 'Doing the thing…',
    'Making the pixels behave…', 'Herding cats, but digital…', 'Channeling my inner librarian…',
    'Brewing a fresh batch of answers…', 'Stirring the pot of ideas…', 'Letting the gears grind…',
    'Tightening the loose bolts…', 'Applying elbow grease…', 'Adjusting the antenna…',
    'Tuning into the answer channel…', 'Summoning the focus gremlin…', 'Negotiating with the clock…',
    'Running on pure vibes now…', 'Trusting the process… mostly…', 'Following my nose…',
    'Taking the scenic route…', 'Checking under the couch cushions…', 'Shaking out the cobwebs…',
    'Giving the brain a pep talk…', 'Doing mental gymnastics…', 'Practicing my confident face…',
    'Looking busy in a productive way…', 'Making progress, I think…', 'Definitely not panicking…',
    'Panicking quietly but productively…', 'Asking my future self for help…', 'Outsourcing to my imaginary intern…',
    'Blaming the intern, then fixing it…', 'Taking full credit for the idea…', 'Losing the thread, finding it again…',
    'Finding the plot…', 'Reading between the lines…', 'Connecting the pixel dots…',
    'Juggling a few too many thoughts…', 'Stacking the boxes neatly…', 'Organizing my imaginary desk…',
  ],
  zh: [
    // classic busy / battle
    '战斗中…', '燃烧中…', '火力全开…', '大脑加载中…', '思考人生中…', '努力搬砖中…', '正在翻箱倒柜…',
    '让子弹飞一会儿…', '正在头脑风暴…', '挽起袖子干…', '认真工作中…', '疯狂运转中…', '正在拼图…',
    '顺着线索查…', '正在整理思路…', '正在大力出奇迹…', '正在驯服数据…', '正在收拾残局…', '正在拧螺丝…',
    '狂敲键盘中…', '沉思中…', '脑子冒烟中…', '正在规划路线…', '正在摆弄像素…', '正在请教祖师爷…',
    '正在摇晃魔法球…', '酝酿中…', '小火慢炖中…', '正在算数…', '正在看地图…', '削铅笔中…',
    '正在热脑…', '正在注入灵魂…', '正在拼装零件…', '正在追查…', '正在调参数…', '正在拨开关…',
    '正在打磨想法…', '掉进兔子洞…', '正在理线…', '灵光一闪中…', '专注模式…', '进入状态…',
    '正在加速…', '马上就好…', '哼哧哼哧…', '咔咔运转…', '正在行动…', '埋头苦干…',
    '快好了…', '施展魔法中…', '正在汇聚…', '正在化解…', '正在动脑筋…', '正在翻找答案…',
    // more self-deprecating / joking
    '假装很懂中…', '让仓鼠再跑快一点…', '正在和 CPU 讨价还价…', '试图贿赂电子…', '对着空气使劲中…',
    '正在以人类速度计算…', '已经很努力了，相信我…', '专业地临场发挥中…', '假装一切尽在掌握…',
    '正在临时编计划…', '死盯着问题看…', '认真地和像素对视…', '努力看起来很忙…', '正在维持聪明人设…',
    '给灵感加点温度…', '正在给大脑上发条…', '喂食灵感小精灵…', '试图说服服务器配合…',
    '用尽最后几个脑细胞…', '向明天的自己借脑细胞…', '靠咖啡和乐观续命中…', '假装喝了一口咖啡…',
    '正在热昨天的剩饭…', '微波炉热一下新想法…', '在吐司落地前接住它…', '跟着灰尘里的脚印走…',
    '眯着眼看小字…', '难得读一遍说明书…', '经典重启大法…', '敲敲轮胎看看响不响…', '拿小棍子轻轻戳一戳…',
    '正在郑重地教育它…', '小声哄编译器…', '和报错信息交朋友…', '提前给 linter 道歉…',
    '正在掷骰子看智慧值…', '请教魔法海螺…', '掰手指头算数…', '用很小的声音思考…', '加大脑内音量…',
    '侦探模式启动…', '戴上思考小帽…', '整理虚拟领带…', '夸张地掰掰手指…', '先做个热身拉伸…',
    '在脑子里挪家具…', '追着最后一颗弹珠跑…', '双手小心捧着这个想法…', '踮脚穿过边界情况…',
    '给长任务带点零食…', '用慢跑速度冲刺…', '启动通量电容器…', '摇一摇简笔画板…', '吹一吹卡带…',
    '先拔掉再插回去…', '好好跟互联网商量…', '交叉验证一下直觉…', '检查完再检查…', '反复确认显而易见的…',
    '假装自己是台智能冰箱…', '擦擦水晶球上的灰…', '给灵感油箱加满…', '就是干…', '让像素乖乖听话…',
    '像放羊一样放代码…', '召唤内心图书管理员…', '现泡一批答案…', '搅一搅灵感汤…', '让齿轮再磨一会儿…',
    '把松动螺丝拧紧…', '撸起袖子加点力气…', '调整一下天线…', '调频道找答案…', '召唤专注小妖怪…',
    '和时钟商量时间…', '现在全靠直觉了…', '相信流程…大概吧…', '跟着感觉走…', '走一遍风景好的路…',
    '翻翻沙发缝里…', '抖一抖脑子里的灰…', '给大脑开个动员会…', '做点脑内体操…', '练习自信的表情…',
    '正在很有效地看起来很忙…', '有进展了，应该有吧…', '绝对没慌…', '表面镇定内心狂翻页…',
    '向未来的自己求助…', '外包给想象中的实习生…', '先甩锅给实习生再修好…', '理直气壮地接住这个主意…',
    '线头掉了再捡回来…', '重新找到剧情…', '逐字逐句看出言外之意…', '正在把像素点连起来…',
    '同时抛太多想法中…', '把盒子一个个码整齐…', '整理想象中的桌面…',
  ],
}
