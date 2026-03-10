// ────────────────────────────────────────────────────────────
//  Word Chain Battle – Client Logic
// ────────────────────────────────────────────────────────────

const socket = io('/wordlechain');

// ─── State ───────────────────────────────────────────────────
let myId = null;
let myRoomCode = null;
let isHost = false;
let players = [];
let gameStatus = 'lobby'; // lobby | pickLetter | playing | pickingAfterTimeout | ended
let currentPrefix = '';
let currentPlayerId = null;
let timerInterval = null;
let timerSeconds = 13;

// ─── DOM Helpers ─────────────────────────────────────────────
function showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    const el = document.getElementById(id);
    if (el) el.classList.add('active');
}

function $(id) { return document.getElementById(id); }

function showToast(msg, type = 'info') {
    const container = $('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = msg;
    container.appendChild(toast);
    setTimeout(() => toast.classList.add('show'), 10);
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 400);
    }, 3000);
}

// ─── Sounds ──────────────────────────────────────────────────
function playSound(id) {
    const snd = document.getElementById(id);
    if (snd) { snd.currentTime = 0; snd.play().catch(() => { }); }
}

// ─── Room Code Input auto-uppercase ──────────────────────────
$('room-code-input').addEventListener('input', function () {
    this.value = this.value.toUpperCase();
});

// ─── Lobby Actions ───────────────────────────────────────────
function createRoom() {
    const nickname = $('nickname').value.trim();
    if (!nickname) return showToast('Enter a nickname!', 'error');
    socket.emit('createRoom', { nickname });
}

function joinRoom() {
    const nickname = $('nickname').value.trim();
    const roomCode = $('room-code-input').value.trim().toUpperCase();
    if (!nickname) return showToast('Enter a nickname!', 'error');
    if (!roomCode) return showToast('Enter a room code!', 'error');
    socket.emit('joinRoom', { roomCode, nickname });
}

function startGame() {
    socket.emit('startGame');
}

function leaveRoom() {
    socket.emit('leaveRoom');
    location.reload();
}

// ─── Game Actions ────────────────────────────────────────────
function submitWord() {
    const input = $('word-input');
    const word = input.value.trim().toUpperCase();
    if (word.length === 0) return;
    socket.emit('submitWord', word);
}

function pickLetter(letter) {
    if (gameStatus === 'pickLetter') {
        socket.emit('pickLetter', letter);
    } else if (gameStatus === 'pickingAfterTimeout') {
        socket.emit('pickLetterAfterTimeout', letter);
    }
}

function sendReaction(emoji) {
    socket.emit('reaction', emoji);
}

function restartGame() {
    socket.emit('restartGame');
}

// ─── Typing broadcast ───────────────────────────────────────
$('word-input').addEventListener('input', function () {
    const text = this.value.toUpperCase();
    socket.emit('typing', text);
    updateLivePreview(text);
    playSound('audio-typing');
});

$('word-input').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') submitWord();
});

// ─── Mobile Keyboard ─────────────────────────────────────────
document.querySelectorAll('.mob-key').forEach(key => {
    key.addEventListener('click', () => {
        const val = key.dataset.mobKey;
        const input = $('word-input');
        if (val === 'ENTER') {
            submitWord();
        } else if (val === 'BACKSPACE') {
            input.value = input.value.slice(0, -1);
            input.dispatchEvent(new Event('input'));
        } else {
            input.value += val;
            input.dispatchEvent(new Event('input'));
        }
        input.focus();
    });
});

// ─── Rendering Functions ─────────────────────────────────────

function renderPlayersWaiting(playerList) {
    const container = $('players-list');
    if (!container) return;
    container.innerHTML = playerList.map(p => `
        <div class="player-item ${p.id === (players.find(pl => pl.id === myId) || {}).id ? 'me' : ''} ${p.disconnected ? 'disconnected' : ''}">
            ${isHost && p.id === myId ? '👑 ' : ''}${p.nickname}
        </div>
    `).join('');
}

function renderPlayersGame(playerList) {
    const container = $('players-game-list');
    if (!container) return;
    container.innerHTML = playerList.map(p => {
        const hearts = p.alive
            ? '❤️'.repeat(p.lives) + '🖤'.repeat(Math.max(0, 5 - p.lives))
            : '💀';
        const isCurrentTurn = currentPlayerId === p.id;
        const classes = [
            'player-card',
            p.alive ? '' : 'eliminated',
            isCurrentTurn ? 'active-turn' : '',
            p.id === myId ? 'is-me' : '',
            p.disconnected ? 'disconnected' : ''
        ].filter(Boolean).join(' ');

        return `
            <div class="${classes}" data-player-id="${p.id}">
                <div class="player-info">
                    <span class="player-name">${p.nickname}</span>
                    ${isHost && p.id === players[0]?.id ? ' 👑' : ''}
                </div>
                <div class="player-hearts">${hearts}</div>
            </div>
        `;
    }).join('');
}

function updateLivePreview(text) {
    const preview = $('live-preview');
    if (!preview) return;
    preview.innerHTML = `<span class="typed-part">${text}</span>`;
}

function setPrefix(prefix) {
    currentPrefix = prefix;
    const el = $('current-prefix');
    if (el) el.textContent = prefix;
    const input = $('word-input');
    if (input) {
        input.value = '';
        input.placeholder = `Type a word starting with ${prefix}...`;
    }
    updateLivePreview('');
}

function startTimer(seconds) {
    stopTimer();
    timerSeconds = seconds;
    updateTimerDisplay();

    timerInterval = setInterval(() => {
        timerSeconds--;
        if (timerSeconds < 0) timerSeconds = 0;
        updateTimerDisplay();
        // Play warning sound at 3 seconds, only for the active player
        if (timerSeconds === 3 && currentPlayerId === myId) {
            playSound('audio-timer');
        }
    }, 1000);
}

function stopTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

function updateTimerDisplay() {
    const timerEl = $('turn-timer');
    const timerBar = $('timer-bar');
    if (timerEl) {
        timerEl.textContent = `${timerSeconds}s`;
        timerEl.className = timerSeconds <= 3 ? 'timer-panic' : '';
    }
    if (timerBar) {
        const pct = (timerSeconds / 13) * 100;
        timerBar.style.width = pct + '%';
        if (timerSeconds <= 3) {
            timerBar.classList.add('panic');
        } else {
            timerBar.classList.remove('panic');
        }
    }
}

function setInputEnabled(enabled) {
    const input = $('word-input');
    const btn = $('submit-btn');
    if (input) input.disabled = !enabled;
    if (btn) btn.disabled = !enabled;
}

function showLetterPicker(show) {
    const picker = $('letter-picker-overlay');
    if (!picker) return;
    if (show) {
        // Generate 4 random unique letters
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
        const shuffled = alphabet.sort(() => Math.random() - 0.5);
        const chosen = shuffled.slice(0, 4);
        const grid = $('letter-grid');
        if (grid) {
            grid.innerHTML = chosen.map(l =>
                `<button class="letter-btn" onclick="pickLetter('${l}')">${l}</button>`
            ).join('');
        }
    }
    picker.style.display = show ? 'flex' : 'none';
}

function showEndModal(show, data = {}) {
    const modal = $('end-modal');
    if (!modal) return;
    if (show) {
        modal.classList.add('active');
        const title = $('modal-title');
        const subtitle = $('modal-subtitle');
        if (data.winnerId === myId) {
            if (title) title.textContent = '🏆 YOU WIN!';
            if (subtitle) subtitle.textContent = 'You are the last one standing!';
            playSound('audio-win');
        } else if (data.winnerNickname) {
            if (title) title.textContent = '🏆 Game Over';
            if (subtitle) subtitle.textContent = `${data.winnerNickname} wins!`;
        } else {
            if (title) title.textContent = '💀 Game Over';
            if (subtitle) subtitle.textContent = 'No survivors!';
        }
        // Leaderboard
        renderEndLeaderboard(data.players || []);
        // Host controls
        const hostControls = $('host-end-controls');
        if (hostControls) hostControls.style.display = isHost ? 'block' : 'none';
    } else {
        modal.classList.remove('active');
    }
}

function renderEndLeaderboard(playerList) {
    const lb = $('end-leaderboard');
    if (!lb) return;
    const sorted = [...playerList].sort((a, b) => b.lives - a.lives);
    lb.innerHTML = sorted.map((p, i) => `
        <div class="lb-row ${p.alive ? 'alive' : 'dead'}">
            <span class="lb-rank">${i + 1}.</span>
            <span class="lb-name">${p.nickname}</span>
            <span class="lb-lives">${p.alive ? '❤️'.repeat(p.lives) : '💀'}</span>
        </div>
    `).join('');
}

function addWordToHistory(word, nickname, valid) {
    const list = $('word-history');
    if (!list) return;
    const item = document.createElement('div');
    item.className = `history-item ${valid ? 'valid' : 'invalid'}`;
    item.innerHTML = `<span class="history-word">${valid ? '✅' : '❌'} ${word}</span><span class="history-player">${nickname}</span>`;
    list.prepend(item);
    // Keep only last 20 items
    while (list.children.length > 20) list.removeChild(list.lastChild);
}

function showFloatingEmoji(emoji, nickname) {
    const container = $('emoji-reactions');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'floating-emoji';
    el.textContent = emoji;
    el.style.left = Math.random() * 80 + 10 + '%';
    container.appendChild(el);
    setTimeout(() => el.remove(), 2000);
}

// ─── Socket Events ───────────────────────────────────────────

socket.on('connect', () => {
    myId = socket.id;
    console.log('[WORDLECHAIN] Connected:', myId);
});

socket.on('roomCreated', ({ roomCode }) => {
    myRoomCode = roomCode;
    isHost = true;
    $('display-room-code').textContent = roomCode;
    $('start-btn').style.display = 'inline-block';
    renderPlayersWaiting(players.length ? players : [{ id: myId, nickname: $('nickname').value.trim() }]);
    showScreen('waiting-screen');
});

socket.on('playerJoined', ({ players: pList }) => {
    players = pList;
    renderPlayersWaiting(players);
    if (!myRoomCode && players.find(p => p.id === myId)) {
        myRoomCode = true;
        showScreen('waiting-screen');
    }
    $('display-room-code').textContent = $('display-room-code').textContent || '';
});

socket.on('playerReconnected', ({ oldId, newId, nickname, players: pList }) => {
    players = pList;
    if (oldId === myId) myId = newId;
    renderPlayersWaiting(players);
    showToast(`${nickname} reconnected`, 'info');
});

socket.on('reconnectState', (state) => {
    isHost = state.isHost;
    players = state.players;
    gameStatus = state.gameState.status;
    currentPrefix = state.gameState.currentPrefix;
    currentPlayerId = state.gameState.currentPlayer?.id;
    if (gameStatus === 'playing') {
        showScreen('game-screen');
        setPrefix(currentPrefix);
        renderPlayersGame(players);
        setInputEnabled(currentPlayerId === myId);
    }
});

socket.on('gameStarted', ({ players: pList, pickerNickname, pickerId }) => {
    players = pList;
    gameStatus = 'pickLetter';
    showScreen('game-screen');
    renderPlayersGame(players);
    setInputEnabled(false);

    if (pickerId === myId) {
        showLetterPicker(true);
        showToast('Pick the starting letter!', 'info');
    } else {
        showToast(`${pickerNickname} is picking the starting letter...`, 'info');
    }
});

socket.on('prefixSet', ({ prefix, currentPlayer, players: pList, autoGenerated }) => {
    players = pList;
    gameStatus = 'playing';
    currentPlayerId = currentPlayer?.id;
    setPrefix(prefix);
    renderPlayersGame(players);
    showLetterPicker(false);

    const isMyTurn = currentPlayerId === myId;
    setInputEnabled(isMyTurn);
    if (isMyTurn) {
        $('word-input')?.focus();
        showToast('Your turn! Type a word starting with ' + prefix, 'info');
    } else {
        showToast(`${currentPlayer?.nickname}'s turn`, 'info');
    }
    if (autoGenerated) {
        showToast(`Letter "${prefix}" was auto-picked`, 'info');
    }
});

socket.on('turnStarted', ({ currentPlayer, prefix, seconds }) => {
    currentPlayerId = currentPlayer?.id;
    currentPrefix = prefix;
    setPrefix(prefix);
    startTimer(seconds);
    renderPlayersGame(players);

    const isMyTurn = currentPlayerId === myId;
    setInputEnabled(isMyTurn);
    $('word-input').value = '';
    updateLivePreview('');

    const turnLabel = $('turn-label');
    if (turnLabel) {
        turnLabel.textContent = isMyTurn ? '🎯 YOUR TURN!' : `⏳ ${currentPlayer?.nickname}'s turn`;
        turnLabel.className = isMyTurn ? 'turn-label my-turn' : 'turn-label';
    }

    if (isMyTurn) $('word-input')?.focus();
});

socket.on('wordResult', ({ valid, message, playerId, playerNickname, lives, eliminated, players: pList }) => {
    if (pList) {
        players = pList;
        renderPlayersGame(players);
    }
    if (!valid) {
        showToast(message, 'error');
        playSound('audio-error');
        if (playerId && playerNickname) {
            addWordToHistory(message, playerNickname, false);
        }
        if (eliminated && playerId === myId) {
            setInputEnabled(false);
            showToast('💀 You have been eliminated! You are now a spectator.', 'error');
        }
    }
});

socket.on('wordAccepted', ({ word, playerId, playerNickname, newPrefix, currentPlayer, players: pList }) => {
    players = pList;
    currentPlayerId = currentPlayer?.id;
    setPrefix(newPrefix);
    renderPlayersGame(players);
    showToast(`✅ ${playerNickname}: ${word}`, 'success');
    addWordToHistory(word, playerNickname, true);
});

socket.on('turnTimeout', ({ playerId, playerNickname, lives, eliminated, players: pList }) => {
    players = pList;
    stopTimer();
    renderPlayersGame(players);
    showToast(`⏰ ${playerNickname} ran out of time! -1 ❤️`, 'error');
    playSound('audio-error');

    if (eliminated && playerId === myId) {
        setInputEnabled(false);
        showToast('💀 You have been eliminated!', 'error');
    }
});

socket.on('awaitingLetterPick', ({ pickerId, pickerNickname }) => {
    gameStatus = 'pickingAfterTimeout';
    setInputEnabled(false);
    stopTimer();
    if (pickerId === myId) {
        showLetterPicker(true);
        showToast('Pick the starting letter for your opponent!', 'info');
    } else {
        showToast(`${pickerNickname} is picking the next letter...`, 'info');
    }
});

socket.on('playerTyping', ({ playerId, text }) => {
    if (playerId !== myId) {
        updateLivePreview(text);
        playSound('audio-typing');
    }
});

socket.on('playerReaction', ({ nickname, emoji }) => {
    showFloatingEmoji(emoji, nickname);
});

socket.on('gameOver', ({ winnerId, winnerNickname, players: pList }) => {
    players = pList;
    gameStatus = 'ended';
    stopTimer();
    setInputEnabled(false);
    renderPlayersGame(players);
    showEndModal(true, { winnerId, winnerNickname, players: pList });
});

socket.on('gameRestarted', ({ players: pList }) => {
    players = pList;
    gameStatus = 'lobby';
    showEndModal(false);
    stopTimer();
    $('word-history').innerHTML = '';
    showScreen('waiting-screen');
    renderPlayersWaiting(players);
    showToast('Game restarted! Waiting for host to start...', 'info');
});

socket.on('newHost', ({ hostId, hostNickname }) => {
    isHost = (hostId === myId);
    showToast(`🔹 New host: ${hostNickname}`, 'info');
    if (isHost && $('start-btn')) $('start-btn').style.display = 'inline-block';
});

socket.on('playerLeft', ({ playerId, players: pList }) => {
    players = pList;
    renderPlayersGame(players);
    renderPlayersWaiting(players);
});

socket.on('playerDisconnected', ({ nickname, players: pList }) => {
    players = pList;
    renderPlayersGame(players);
    showToast(`${nickname} disconnected`, 'error');
});

socket.on('error', (msg) => {
    showToast(msg, 'error');
});

socket.on('disconnect', () => {
    showToast('Connection lost. Reconnecting...', 'error');
});

socket.on('connect_error', () => {
    showToast('Cannot connect to server.', 'error');
});
