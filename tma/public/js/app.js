// Telegram Web App initialization
const tg = window.Telegram.WebApp;
let user = null;
let checks = [];
let currentPage = 1;
const ITEMS_PER_PAGE = 10;

// Initialize the app
function initApp() {
    // Basic initialization
    tg.ready();
    
    // Request full screen if supported (Bot API 8.0+)
    if (tg.requestFullscreen && parseFloat(tg.version) >= 6.1) {
        tg.requestFullscreen();
    } else {
        tg.expand();
    }

    // Set header color
    if (tg.setHeaderColor) {
        tg.setHeaderColor(tg.themeParams.header_bg_color || tg.themeParams.bg_color || '#ffffff');
    }

    // Handle closing confirmation
    if (tg.enableClosingConfirmation) {
        tg.enableClosingConfirmation();
    }

    // Get user data
    // WARNING: initDataUnsafe is insecure for sensitive operations, 
    // but useful for immediate UI rendering before backend verification.
    user = tg.initDataUnsafe.user;

    if (user) {
        // We are inside Telegram
        loadUserData();
        loadChecks();
        checkAdmin();
        
        // Hide login widget if it was somehow visible
        const loginWidget = document.getElementById('login-widget');
        if (loginWidget) loginWidget.classList.add('hidden');
    } else {
        // We are outside Telegram (web browser)
        document.getElementById('loading').classList.add('hidden');
        document.getElementById('login-widget').classList.remove('hidden');
        
        // Web visitors get a landing card with an Open in Telegram button (no Telegram login widget: this domain is not registered with BotFather).
        
        // Show "Open in Telegram" button when outside Telegram
        const openTgBtn = document.getElementById('open-in-telegram-btn');
        if (openTgBtn) openTgBtn.classList.remove('hidden');
    }

    // Apply theme initially and listen for changes
    applyTheme();
    tg.onEvent('themeChanged', applyTheme);
    
    // Listen for viewport changes
    tg.onEvent('viewportChanged', () => {
        // Adjust layout if needed
        console.log('Viewport changed:', tg.viewportHeight);
    });
}

// Check if user is admin
async function checkAdmin() {
    try {
        // Send initData for verification instead of just ID
        const headers = {
            'Content-Type': 'application/json',
            'X-Telegram-Init-Data': tg.initData // Send raw initData
        };

        // Fallback for dev/test without backend validation implemented yet
        // In production, backend MUST validate the hash
        const res = await fetch(`/api/user/role?userId=${user.id}`, { headers });
        
        if (!res.ok) throw new Error('Network response was not ok');
        
        const data = await res.json();
        
        if (data.role === 'owner' || data.role === 'admin') {
            document.getElementById('admin-dashboard').classList.remove('hidden');
            // If owner, show infinity symbol for credits
            if (data.role === 'owner') {
                const creditsEl = document.getElementById('credits-remaining');
                if (creditsEl) creditsEl.textContent = '∞';
            }
            loadAdminStats();
            loadAdminUsers();
            loadAdminFeedback();
        }
    } catch (e) {
        console.error('Role check failed:', e);
    }
}

// Load admin stats
function loadAdminStats() {
    // A whole-request failure must not leave a stale or default value on
    // the revenue tile: dash it, like the count tiles' initial state.
    const dashRevenue = () => {
        const el = document.getElementById('admin-revenue-inr');
        if (el) el.textContent = '-';
    };
    fetch('/api/admin/stats', {
        headers: { 'X-Telegram-Init-Data': tg.initData }
    })
    .then(r => r.json())
    .then(d => {
        if (d.error) { dashRevenue(); return; }
        // The endpoint marks failed sub-queries as null (see `errors` in
        // the response): dash only those tiles, show real values — 0
        // included — for the rest.
        const showCount = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = value === null || value === undefined ? '-' : value;
        };
        showCount('admin-users', d.users);
        showCount('admin-banned', d.banned);
        showCount('admin-checks', d.checks);
        const revenueEl = document.getElementById('admin-revenue-inr');
        if (revenueEl) revenueEl.textContent = d.revenue ? '₹' + (d.revenue.inr || 0) : '-';
        const starsEl = document.getElementById('admin-revenue-stars');
        if (starsEl) starsEl.textContent = d.revenue ? (d.revenue.stars || 0) : '-';
    })
    .catch(e => { console.error('Admin stats error:', e); dashRevenue(); });
}

function showAdminListMessage(container, message) {
    container.textContent = '';
    const p = document.createElement('p');
    p.textContent = message;
    container.appendChild(p);
}

// Load admin user list (latest first). Rendered with createElement /
// textContent only, like the check history: user-controlled names are
// never interpolated into innerHTML.
function loadAdminUsers() {
    const container = document.getElementById('admin-users-list');
    if (!container) return;
    fetch('/api/admin/users', {
        headers: { 'X-Telegram-Init-Data': tg.initData }
    })
    .then(r => r.json())
    .then(d => {
        if (d.error) { showAdminListMessage(container, 'Could not load users'); return; }
        const users = d.users || [];
        container.textContent = '';
        if (users.length === 0) {
            showAdminListMessage(container, 'No users yet');
            return;
        }
        users.forEach(u => {
            const item = document.createElement('div');
            item.className = 'check-item';

            const detailsDiv = document.createElement('div');
            detailsDiv.className = 'check-details';

            const nameDiv = document.createElement('div');
            nameDiv.className = 'check-type';
            nameDiv.textContent = u.first_name || 'User';

            const metaDiv = document.createElement('div');
            metaDiv.className = 'check-date';
            const username = u.username ? '@' + u.username : '—';
            const joined = u.created_at ? new Date(u.created_at).toLocaleDateString() : '-';
            const consent = u.consent_given ? '✅ consent' : '❌ no consent';
            metaDiv.textContent = `${username} · Joined: ${joined} · ${consent}`;

            detailsDiv.appendChild(nameDiv);
            detailsDiv.appendChild(metaDiv);

            const planDiv = document.createElement('div');
            planDiv.className = 'check-result';
            const badgeDiv = document.createElement('div');
            badgeDiv.className = 'risk-badge';
            badgeDiv.textContent = u.plan || 'free';
            planDiv.appendChild(badgeDiv);

            item.appendChild(detailsDiv);
            item.appendChild(planDiv);
            container.appendChild(item);
        });
    })
    .catch(e => { console.error('Admin users error:', e); showAdminListMessage(container, 'Could not load users'); });
}

// Load admin feedback list (latest first), same XSS-safe rendering.
function loadAdminFeedback() {
    const container = document.getElementById('admin-feedback-list');
    if (!container) return;
    fetch('/api/admin/feedback', {
        headers: { 'X-Telegram-Init-Data': tg.initData }
    })
    .then(r => r.json())
    .then(d => {
        if (d.error) { showAdminListMessage(container, 'Could not load feedback'); return; }
        const feedback = d.feedback || [];
        container.textContent = '';
        if (feedback.length === 0) {
            showAdminListMessage(container, 'No feedback yet');
            return;
        }
        feedback.forEach(f => {
            const item = document.createElement('div');
            item.className = 'check-item';

            const detailsDiv = document.createElement('div');
            detailsDiv.className = 'check-details';

            const typeDiv = document.createElement('div');
            typeDiv.className = 'check-type';
            typeDiv.textContent = `${(f.type || 'other').toUpperCase()} · ${f.status || 'open'}`;

            const metaDiv = document.createElement('div');
            metaDiv.className = 'check-date';
            const from = f.username ? `${f.first_name || 'User'} (@${f.username})` : (f.first_name || 'User');
            const date = f.created_at ? new Date(f.created_at).toLocaleDateString() : '-';
            metaDiv.textContent = `${from} · ${date}`;

            const messageP = document.createElement('p');
            messageP.textContent = f.message || '';

            detailsDiv.appendChild(typeDiv);
            detailsDiv.appendChild(metaDiv);
            detailsDiv.appendChild(messageP);

            item.appendChild(detailsDiv);
            container.appendChild(item);
        });
    })
    .catch(e => { console.error('Admin feedback error:', e); showAdminListMessage(container, 'Could not load feedback'); });
}

function adminBroadcast() {
    hapticFeedback('medium');
    tg.showPopup({
        title: 'Broadcast',
        message: 'To send a broadcast, use the /broadcast command in the bot.',
        buttons: [{type: 'ok'}]
    });
}

function isTelegramWebAppVersionAtLeast(requiredVersion) {
    const parseVersion = (version) => String(version || '0')
        .split('.')
        .map(part => Number.parseInt(part, 10) || 0);
    const current = parseVersion(tg.version);
    const required = parseVersion(requiredVersion);

    for (let index = 0; index < Math.max(current.length, required.length); index += 1) {
        const currentPart = current[index] || 0;
        const requiredPart = required[index] || 0;
        if (currentPart !== requiredPart) return currentPart > requiredPart;
    }

    return true;
}

function showAppAlert(message) {
    if (typeof tg.showAlert === 'function' && isTelegramWebAppVersionAtLeast('6.2')) {
        tg.showAlert(message);
        return;
    }

    // Telegram Web App API 6.1 and earlier do not provide showAlert.
    window.alert(message);
}

function adminViewLogs() {
    hapticFeedback('light');
    showAppAlert('Audit logs viewer coming soon!');
}

// Apply Telegram theme
function applyTheme() {
    const themeParams = tg.themeParams;
    if (themeParams) {
        const root = document.documentElement;
        
        // Set CSS variables from theme params
        const setVar = (name, value) => {
            if (value) root.style.setProperty(name, value);
        };

        setVar('--tg-theme-bg-color', themeParams.bg_color);
        setVar('--tg-theme-text-color', themeParams.text_color);
        setVar('--tg-theme-hint-color', themeParams.hint_color);
        setVar('--tg-theme-link-color', themeParams.link_color);
        setVar('--tg-theme-button-color', themeParams.button_color);
        setVar('--tg-theme-button-text-color', themeParams.button_text_color);
        setVar('--tg-theme-secondary-bg-color', themeParams.secondary_bg_color);
        setVar('--tg-theme-header-bg-color', themeParams.header_bg_color);
        setVar('--tg-theme-section-bg-color', themeParams.section_bg_color);
        
        // Add dark mode class if needed
        if (themeParams.bg_color && isDarkColor(themeParams.bg_color)) {
            document.body.classList.add('dark');
        } else {
            document.body.classList.remove('dark');
        }
        
        // Update header color dynamically
        if (tg.setHeaderColor) {
            tg.setHeaderColor(themeParams.header_bg_color || themeParams.bg_color);
        }
        
        // Update bottom bar color if supported (Bot API 7.10+)
        if (tg.setBottomBarColor) {
            tg.setBottomBarColor(themeParams.bottom_bar_bg_color || themeParams.secondary_bg_color || themeParams.bg_color);
        }
    }
}

// Check if color is dark
function isDarkColor(color) {
    if (!color) return false;
    const hex = color.replace('#', '');
    const r = parseInt(hex.substr(0, 2), 16);
    const g = parseInt(hex.substr(2, 2), 16);
    const b = parseInt(hex.substr(4, 2), 16);
    const brightness = ((r * 299) + (g * 587) + (b * 114)) / 1000;
    return brightness < 128;
}

// Load user data from Supabase
async function loadUserData() {
    try {
        const headers = { 'X-Telegram-Init-Data': tg.initData };
        // Fetch actual user data from backend
        const res = await fetch(`/api/user/profile?userId=${user.id}`, { headers });
        
        if (!res.ok) {
             showError('Could not load your account right now. Please try again.');
             updateUI({
                 username: user.username || user.first_name,
                 plan: 'free',
                 created_at: new Date().toISOString(),
                 daily_credits: '-',
                 permanent_credits: '-',
                 total_checks: '-'
             });
             return;
        }

        const profile = await res.json();
        updateUI(profile);
        
    } catch (error) {
        console.error('Failed to load user data:', error);
        showError('Could not load your account right now. Please try again.');
        updateUI({
            username: user.username || user.first_name,
            plan: 'unknown',
            created_at: new Date().toISOString(),
            daily_credits: '-',
            permanent_credits: '-',
            total_checks: '-'
        });
    }
}

function updateUI(profile) {
    if (profile) {
        const safeText = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        };

        safeText('user-username', profile.username || user.first_name);
        safeText('user-plan', formatPlanName(profile.plan));
        safeText('user-created', new Date(profile.created_at).toLocaleDateString());
        safeText('credits-remaining', profile.daily_credits);
        safeText('bonus-credits', profile.permanent_credits || 0);
        safeText('total-checks', profile.total_checks || 0);
    }
    
    document.getElementById('loading').classList.add('hidden');
    document.getElementById('main-content').classList.remove('hidden');
}

function formatPlanName(plan) {
    const names = {
        'free': 'Free',
        'ind_weekly': 'Weekly Pass',
        'ind_monthly': 'Monthly Premium',
        'ind_annual': 'Annual Premium',
        'ind_lifetime': 'Lifetime',
        'grp_monthly': 'Group Monthly',
        'grp_annual': 'Group Annual'
    };
    return names[plan] || plan;
}

// Load recent checks
async function loadChecks() {
    try {
        const headers = { 'X-Telegram-Init-Data': tg.initData };
        const res = await fetch(`/api/user/checks?userId=${user.id}&page=${currentPage}&limit=${ITEMS_PER_PAGE}`, { headers });
        
        if (!res.ok) throw new Error('Failed to fetch checks');
        
        const data = await res.json();
        const newChecks = data.checks || [];
        
        if (currentPage === 1) {
            checks = newChecks;
        } else {
            checks = [...checks, ...newChecks];
        }
        
        renderChecks();
        
        // Hide "Load More" if no more checks
        if (newChecks.length < ITEMS_PER_PAGE) {
            document.getElementById('load-more-btn').classList.add('hidden');
        } else {
            document.getElementById('load-more-btn').classList.remove('hidden');
        }

    } catch (error) {
        console.error('Failed to load checks:', error);
        if (currentPage === 1) {
            const container = document.getElementById('recent-checks');
            container.textContent = '';

            const errorDiv = document.createElement('div');
            errorDiv.className = 'loading';
            errorDiv.setAttribute('role', 'alert');
            errorDiv.setAttribute('aria-live', 'assertive');

            const iconDiv = document.createElement('div');
            iconDiv.setAttribute('aria-hidden', 'true');
            iconDiv.style.fontSize = '2rem';
            iconDiv.style.marginBottom = '8px';
            iconDiv.textContent = '⚠️';
            errorDiv.appendChild(iconDiv);

            const msgP = document.createElement('p');
            msgP.style.marginBottom = '16px';
            msgP.textContent = 'Unable to load checks.';
            errorDiv.appendChild(msgP);

            const retryBtn = document.createElement('button');
            retryBtn.className = 'button button-secondary';
            retryBtn.style.maxWidth = '200px';
            retryBtn.style.margin = '0 auto';

            const btnIcon = document.createElement('span');
            btnIcon.setAttribute('aria-hidden', 'true');
            btnIcon.textContent = '🔄 ';
            retryBtn.appendChild(btnIcon);

            retryBtn.appendChild(document.createTextNode('Try Again'));
            retryBtn.onclick = () => loadChecks();

            errorDiv.appendChild(retryBtn);
            container.appendChild(errorDiv);
        }
    }
}

// Render checks in the UI
function renderChecks() {
    const container = document.getElementById('recent-checks');
    
    if (checks.length === 0) {
        container.textContent = '';
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'loading';
        emptyDiv.setAttribute('role', 'status');

        const iconDiv = document.createElement('div');
        iconDiv.setAttribute('aria-hidden', 'true');
        iconDiv.setAttribute('style', 'font-size: 2rem; margin-bottom: 8px;');
        iconDiv.textContent = '🕵️';

        const p1 = document.createElement('p');
        p1.setAttribute('style', 'margin-bottom: 12px; color: var(--tg-theme-text-color);');
        p1.textContent = 'No checks yet';

        const p2 = document.createElement('p');
        p2.setAttribute('style', 'font-size: 13px; margin-bottom: 16px;');
        p2.textContent = 'Forward a message or link to the bot to get started!';

        const btn = document.createElement('button');
        btn.className = 'button button-secondary';
        btn.onclick = openBot;
        btn.setAttribute('style', 'max-width: 200px; margin: 0 auto; padding: 10px 16px; font-size: 14px;');

        const btnIcon = document.createElement('span');
        btnIcon.setAttribute('aria-hidden', 'true');
        btnIcon.textContent = '🤖';

        btn.appendChild(btnIcon);
        btn.appendChild(document.createTextNode(' Open Bot Chat'));

        emptyDiv.appendChild(iconDiv);
        emptyDiv.appendChild(p1);
        emptyDiv.appendChild(p2);
        emptyDiv.appendChild(btn);

        container.appendChild(emptyDiv);
        return;
    }

    if (currentPage === 1) {
        container.textContent = '';
    }

    checks.forEach(check => {
        const icon = check.check_type === 'image' ? '🖼️' : '🔗';
        // A check with no real risk level/score was inconclusive (e.g. its
        // service timed out). Show it as its own inconclusive result with
        // no verdict — never as "0% Risk", which reads as a clean verdict.
        const outcome = typeof SeparateCheckResults !== 'undefined'
            ? SeparateCheckResults.outcomeFromCheckRow(check)
            : null;
        const isInconclusive = outcome
            ? outcome.status !== 'complete'
            : !(check.risk_level && typeof check.score === 'number');
        const riskLevel = isInconclusive ? 'INCONCLUSIVE' : check.risk_level;
        const riskClass = `risk-${riskLevel.toLowerCase()}`;
        const scoreText = isInconclusive ? 'No verdict' : `${Math.round(check.score * 100)}% Risk`;
        const date = new Date(check.created_at).toLocaleDateString();
        const typeLabel = check.check_type === 'image' ? 'Image Analysis' : 'Link Analysis';

        const item = document.createElement('div');
        item.className = 'check-item';
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        item.setAttribute('aria-label', isInconclusive
            ? `${typeLabel} from ${date}. Inconclusive: no verdict for this check.`
            : `${typeLabel} from ${date}. Risk level: ${riskLevel}, ${scoreText}.`);

        item.onclick = () => viewCheckDetails(check.id);
        item.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                viewCheckDetails(check.id);
            }
        };

        const iconDiv = document.createElement('div');
        iconDiv.className = `check-icon ${check.check_type}`;
        iconDiv.setAttribute('aria-hidden', 'true');
        iconDiv.textContent = icon;

        const detailsDiv = document.createElement('div');
        detailsDiv.className = 'check-details';
        detailsDiv.setAttribute('aria-hidden', 'true');

        const typeDiv = document.createElement('div');
        typeDiv.className = 'check-type';
        typeDiv.textContent = typeLabel;

        const dateDiv = document.createElement('div');
        dateDiv.className = 'check-date';
        dateDiv.textContent = date;

        detailsDiv.appendChild(typeDiv);
        detailsDiv.appendChild(dateDiv);

        const resultDiv = document.createElement('div');
        resultDiv.className = 'check-result';
        resultDiv.setAttribute('aria-hidden', 'true');

        const badgeDiv = document.createElement('div');
        badgeDiv.className = `risk-badge ${riskClass}`;
        badgeDiv.textContent = riskLevel;

        const scoreDiv = document.createElement('div');
        scoreDiv.setAttribute('style', 'font-size: 12px; color: var(--tg-theme-hint-color); margin-top: 4px;');
        scoreDiv.textContent = scoreText;

        resultDiv.appendChild(badgeDiv);
        resultDiv.appendChild(scoreDiv);

        item.appendChild(iconDiv);
        item.appendChild(detailsDiv);
        item.appendChild(resultDiv);

        container.appendChild(item);
    });
}

function viewCheckDetails(checkId) {
    hapticFeedback('light');
    // Show this check's own result only. Each check (image / link) carries
    // its own verdict; one check's result is never presented as a verdict
    // on another check, and an inconclusive check shows no verdict at all.
    const check = checks.find(c => c.id === checkId);
    if (check && typeof SeparateCheckResults !== 'undefined') {
        showAppAlert(SeparateCheckResults.describeCheckResult(check));
        return;
    }
    showAppAlert('Detailed report view coming soon!');
}

// Load more checks
async function loadMoreChecks() {
    hapticFeedback('light');
    const btn = document.getElementById('load-more-btn');
    if (btn) {
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        btn.textContent = '';
        const spinnerSpan = document.createElement('span');
        spinnerSpan.setAttribute('aria-hidden', 'true');
        spinnerSpan.textContent = '⏳';
        btn.appendChild(spinnerSpan);
        btn.appendChild(document.createTextNode(' Loading...'));
    }

    try {
        currentPage++;
        await loadChecks();
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.removeAttribute('aria-busy');
            btn.textContent = 'Load More';
        }
    }
}

// Share referral link
function shareReferral() {
    hapticFeedback('medium');
    const referralLink = `https://t.me/NahThatsFakeBot?start=${user.id}`;
    const shareText = `🎁 Get 2 free credits for fake detection! Join Nah That's Fake: ${referralLink}`;
    
    // Use Telegram native sharing if available (Bot API 8.0+)
    if (tg.shareMessage) {
        // Need a prepared message ID for shareMessage, so we might fall back to openTelegramLink or clipboard
        // Simpler: use openTelegramLink with share url
        const url = `https://t.me/share/url?url=${encodeURIComponent(referralLink)}&text=${encodeURIComponent(shareText)}`;
        tg.openTelegramLink(url);
    } else if (navigator.share) {
        navigator.share({
            title: 'Nah That\'s Fake - Referral',
            text: shareText
        });
    } else {
        navigator.clipboard.writeText(shareText);
        showAppAlert('Referral link copied to clipboard!');
    }
}

// Premium information (purchases unavailable)
function upgradePremium() {
    hapticFeedback('light');
    showAppAlert('Purchases are no longer available. Existing Premium plans stay active until their current end date. Any remaining purchased credits are still available.');
}

// Open bot
function openBot() {
    hapticFeedback('light');
    tg.openTelegramLink('https://t.me/NahThatsFakeBot');
}

// Helper for haptic feedback
function hapticFeedback(style) {
    if (tg.HapticFeedback) {
        tg.HapticFeedback.impactOccurred(style);
    }
}

// Show error message
function showError(message) {
    document.getElementById('loading').classList.add('hidden');
    const errorEl = document.getElementById('error');
    if (errorEl) {
        errorEl.textContent = '';

        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.textContent = '⚠️ ';
        errorEl.appendChild(iconSpan);

        const messageNode = document.createTextNode(message);
        errorEl.appendChild(messageNode);

        errorEl.appendChild(document.createElement('br'));
        errorEl.appendChild(document.createElement('br'));

        const retryBtn = document.createElement('button');
        retryBtn.className = 'button button-secondary';
        retryBtn.textContent = '';
        const retrySpan = document.createElement('span');
        retrySpan.setAttribute('aria-hidden', 'true');
        retrySpan.textContent = '🔄';
        retryBtn.appendChild(retrySpan);
        retryBtn.appendChild(document.createTextNode(' Try Again'));
        retryBtn.onclick = () => window.location.reload();

        errorEl.appendChild(retryBtn);
        errorEl.classList.remove('hidden');
    }
}

// Close app
function closeApp() {
    tg.close();
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', initApp);
