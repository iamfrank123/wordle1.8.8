// ────────────────────────────────────────────────────────────
//  Word Chain Battle – Server Logic
//  Socket.IO namespace: /wordlechain
// ────────────────────────────────────────────────────────────

const rooms = {};

// ─── Helpers ─────────────────────────────────────────────────

function generateRoomCode() {
    let code;
    do {
        code = Math.random().toString(36).substring(2, 6).toUpperCase();
    } while (rooms[code]);
    return code;
}

const VOWELS = new Set('AEIOU'.split(''));

function isDoubleConsonantStart(seq) {
    if (seq.length < 2) return false;
    return !VOWELS.has(seq[0]) && !VOWELS.has(seq[1]);
}

/**
 * After a valid word, pick 1–4 ending letters as the next prefix.
 * Probabilities: 50% → 1, 25% → 2, 15% → 3, 10% → 4
 * Skips sequences that start with double consonants.
 */
function generateNextPrefix(word) {
    const upper = word.toUpperCase();
    const roll = Math.random() * 100;
    let counts;
    if (roll < 50) counts = [1];
    else if (roll < 75) counts = [2, 1];
    else if (roll < 90) counts = [3, 2, 1];
    else counts = [4, 3, 2, 1];

    for (const n of counts) {
        if (n > upper.length) continue;
        const seq = upper.slice(-n);
        if (!isDoubleConsonantStart(seq)) return seq;
    }
    // Fallback: last letter (always single, so no double-consonant issue)
    return upper.slice(-1);
}

/**
 * Validate a word using LanguageTool public API.
 * Returns true if the word is recognised (no SPELLING matches).
 */
async function isWordValid(word) {
    try {
        const params = new URLSearchParams({
            text: word.toLowerCase(),
            language: 'en-US',
            disabledRules: 'UPPERCASE_SENTENCE_START,MORFOLOGIK_RULE_EN_US'
        });
        // We keep MORFOLOGIK disabled as a category — we only care about
        // the general spellcheck. Let's use enabledOnly + enabledCategories
        // Actually simpler: just send and check if any match has rule.issueType === 'misspelling'

        const params2 = new URLSearchParams({
            text: word.toLowerCase(),
            language: 'en-US'
        });

        const response = await fetch('https://api.languagetool.org/v2/check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params2.toString()
        });

        if (!response.ok) {
            console.warn('[WORDLECHAIN] LanguageTool API error, allowing word as fallback');
            return true; // fallback: allow if API is down
        }

        const data = await response.json();
        // Check if any match is a spelling/misspelling issue
        const spellingErrors = (data.matches || []).filter(m =>
            m.rule && (
                m.rule.issueType === 'misspelling' ||
                m.rule.id === 'MORFOLOGIK_RULE_EN_US' ||
                m.rule.id === 'HUNSPELL_RULE' ||
                m.rule.id === 'HUNSPELL_NO_SUGGEST_RULE' ||
                (m.rule.category && m.rule.category.id === 'TYPOS')
            )
        );
        return spellingErrors.length === 0;
    } catch (err) {
        console.error('[WORDLECHAIN] LanguageTool fetch error:', err.message);
        return true; // fallback: allow if fetch fails
    }
}

// ─── Main Module ─────────────────────────────────────────────

function initWordleChain(ioMain) {
    const io = ioMain.of('/wordlechain');
    console.log('[WORDLECHAIN] Module initialized on namespace /wordlechain');

    io.on('connection', (socket) => {
        console.log(`[WORDLECHAIN] New connection: ${socket.id}`);

        // ──────────────────────────────────────────────
        //  CREATE ROOM
        // ──────────────────────────────────────────────
        socket.on('createRoom', ({ nickname }) => {
            const roomCode = generateRoomCode();

            rooms[roomCode] = {
                code: roomCode,
                host: socket.id,
                players: [{
                    id: socket.id,
                    nickname: nickname || 'Host',
                    lives: 5,
                    alive: true
                }],
                spectators: [],
                gameState: {
                    status: 'lobby',         // lobby | pickLetter | playing | ended
                    currentPlayerIndex: 0,
                    currentPrefix: '',
                    turnTimer: null,
                    turnDeadline: null,
                    letterPicker: null,       // socket.id of player choosing letter
                    lastWord: null,
                    wordsPlayed: []
                }
            };

            socket.join(roomCode);
            socket.roomId = roomCode;

            socket.emit('roomCreated', { roomCode });
            console.log(`[WORDLECHAIN] Room created: ${roomCode} by ${nickname}`);
        });

        // ──────────────────────────────────────────────
        //  JOIN ROOM
        // ──────────────────────────────────────────────
        socket.on('joinRoom', ({ roomCode, nickname }) => {
            const room = rooms[roomCode];
            if (!room) return socket.emit('error', 'Room not found.');

            const nickLower = (nickname || '').toLowerCase();
            const existing = room.players.find(p => p.nickname.toLowerCase() === nickLower);

            if (existing) {
                if (existing.disconnected) {
                    clearTimeout(existing.disconnectTimeout);
                    existing.disconnected = false;
                    const oldId = existing.id;
                    existing.id = socket.id;
                    if (room.host === oldId) room.host = socket.id;

                    socket.join(roomCode);
                    socket.roomId = roomCode;

                    io.to(roomCode).emit('playerReconnected', {
                        oldId, newId: socket.id, nickname: existing.nickname,
                        players: sanitizePlayers(room)
                    });
                    socket.emit('reconnectState', getFullState(room, socket.id));
                    return;
                } else {
                    return socket.emit('error', 'Nickname already in use.');
                }
            }

            if (room.gameState.status !== 'lobby') {
                return socket.emit('error', 'Game already in progress.');
            }

            room.players.push({
                id: socket.id,
                nickname: nickname || `Player${room.players.length + 1}`,
                lives: 5,
                alive: true
            });

            socket.join(roomCode);
            socket.roomId = roomCode;

            const playerData = sanitizePlayers(room);
            io.to(roomCode).emit('playerJoined', { players: playerData });
            console.log(`[WORDLECHAIN] ${nickname} joined ${roomCode}`);
        });

        // ──────────────────────────────────────────────
        //  START GAME (host only)
        // ──────────────────────────────────────────────
        socket.on('startGame', () => {
            const room = getRoom(socket);
            if (!room || room.host !== socket.id) return;
            if (room.players.length < 2) {
                return socket.emit('error', 'Need at least 2 players to start.');
            }

            // Pick a random player to choose starting letter
            const pickerIndex = Math.floor(Math.random() * room.players.length);
            const picker = room.players[pickerIndex];
            room.gameState.status = 'pickLetter';
            room.gameState.letterPicker = picker.id;

            // The next player after the picker will be the first to play
            room.gameState.currentPlayerIndex = (pickerIndex + 1) % room.players.length;

            io.to(roomCode(socket)).emit('gameStarted', {
                players: sanitizePlayers(room),
                pickerNickname: picker.nickname,
                pickerId: picker.id
            });

            console.log(`[WORDLECHAIN] Game started in ${roomCode(socket)}. Picker: ${picker.nickname}`);
        });

        // ──────────────────────────────────────────────
        //  PICK STARTING LETTER
        // ──────────────────────────────────────────────
        socket.on('pickLetter', (letter) => {
            const room = getRoom(socket);
            if (!room || room.gameState.status !== 'pickLetter') return;
            if (room.gameState.letterPicker !== socket.id) return;

            const clean = (letter || '').toUpperCase().replace(/[^A-Z]/g, '');
            if (clean.length !== 1) return socket.emit('error', 'Pick a single letter A-Z.');

            room.gameState.currentPrefix = clean;
            room.gameState.status = 'playing';

            io.to(roomCode(socket)).emit('prefixSet', {
                prefix: clean,
                currentPlayer: getCurrentPlayer(room),
                players: sanitizePlayers(room)
            });

            startTurnTimer(room, io);
            console.log(`[WORDLECHAIN] Starting letter: ${clean} in ${roomCode(socket)}`);
        });

        // ──────────────────────────────────────────────
        //  SUBMIT WORD
        // ──────────────────────────────────────────────
        socket.on('submitWord', async (word) => {
            const room = getRoom(socket);
            if (!room || room.gameState.status !== 'playing') return;

            const currentP = getAlivePlayerByIndex(room, room.gameState.currentPlayerIndex);
            if (!currentP || currentP.id !== socket.id) return;

            const upper = (word || '').toUpperCase().replace(/[^A-Z]/g, '');
            const prefix = room.gameState.currentPrefix;

            // Check minimum length (3)
            if (upper.length < 3) {
                socket.emit('wordResult', { valid: false, message: 'Word must be at least 3 letters.' });
                return;
            }

            // Check starts with prefix
            if (!upper.startsWith(prefix)) {
                socket.emit('wordResult', { valid: false, message: `Word must start with "${prefix}".` });
                return;
            }

            // Check not already used
            if (room.gameState.wordsPlayed.includes(upper)) {
                socket.emit('wordResult', { valid: false, message: 'Word already used!' });
                return;
            }

            // Validate with LanguageTool
            const valid = await isWordValid(upper);

            if (!valid) {
                // -1 life for invalid word
                currentP.lives--;
                const eliminated = currentP.lives <= 0;
                if (eliminated) currentP.alive = false;

                io.to(roomCode(socket)).emit('wordResult', {
                    valid: false,
                    message: `"${upper}" is not a valid English word! -1 ❤️`,
                    playerId: currentP.id,
                    playerNickname: currentP.nickname,
                    lives: currentP.lives,
                    eliminated,
                    players: sanitizePlayers(room)
                });

                // Don't end turn — let the player keep trying until time runs out
                // Check if game is over
                if (checkGameOver(room, io)) return;
                return;
            }

            // Valid word!
            clearTurnTimer(room);
            room.gameState.wordsPlayed.push(upper);
            room.gameState.lastWord = upper;

            // Generate next prefix from ending letters
            const newPrefix = generateNextPrefix(upper);
            room.gameState.currentPrefix = newPrefix;

            // Move to next alive player
            advanceToNextPlayer(room);

            io.to(roomCode(socket)).emit('wordAccepted', {
                word: upper,
                playerId: currentP.id,
                playerNickname: currentP.nickname,
                newPrefix,
                currentPlayer: getCurrentPlayer(room),
                players: sanitizePlayers(room)
            });

            // Check game over
            if (checkGameOver(room, io)) return;

            // Start new turn timer
            startTurnTimer(room, io);
        });

        // ──────────────────────────────────────────────
        //  LIVE TYPING (broadcast to all)
        // ──────────────────────────────────────────────
        socket.on('typing', (text) => {
            const room = getRoom(socket);
            if (!room) return;
            socket.to(roomCode(socket)).emit('playerTyping', {
                playerId: socket.id,
                text: text || ''
            });
        });

        // ──────────────────────────────────────────────
        //  SPECTATOR REACTION
        // ──────────────────────────────────────────────
        socket.on('reaction', (emoji) => {
            const room = getRoom(socket);
            if (!room) return;
            const player = room.players.find(p => p.id === socket.id);
            if (!player) return;
            io.to(roomCode(socket)).emit('playerReaction', {
                playerId: socket.id,
                nickname: player.nickname,
                emoji: emoji || '👏'
            });
        });

        // ──────────────────────────────────────────────
        //  PICK LETTER AFTER TIMEOUT
        // ──────────────────────────────────────────────
        socket.on('pickLetterAfterTimeout', (letter) => {
            const room = getRoom(socket);
            if (!room || room.gameState.status !== 'pickingAfterTimeout') return;
            if (room.gameState.letterPicker !== socket.id) return;

            const clean = (letter || '').toUpperCase().replace(/[^A-Z]/g, '');
            if (clean.length !== 1) return socket.emit('error', 'Pick a single letter A-Z.');

            room.gameState.currentPrefix = clean;
            room.gameState.status = 'playing';

            // Advance to next alive player
            advanceToNextPlayer(room);

            io.to(roomCode(socket)).emit('prefixSet', {
                prefix: clean,
                currentPlayer: getCurrentPlayer(room),
                players: sanitizePlayers(room)
            });

            if (!checkGameOver(room, io)) {
                startTurnTimer(room, io);
            }
        });

        // ──────────────────────────────────────────────
        //  RESTART GAME (host only)
        // ──────────────────────────────────────────────
        socket.on('restartGame', () => {
            const room = getRoom(socket);
            if (!room || room.host !== socket.id) return;

            clearTurnTimer(room);

            // Reset all players
            room.players.forEach(p => {
                p.lives = 5;
                p.alive = true;
            });

            room.gameState = {
                status: 'lobby',
                currentPlayerIndex: 0,
                currentPrefix: '',
                turnTimer: null,
                turnDeadline: null,
                letterPicker: null,
                lastWord: null,
                wordsPlayed: []
            };

            io.to(roomCode(socket)).emit('gameRestarted', {
                players: sanitizePlayers(room)
            });
        });

        // ──────────────────────────────────────────────
        //  LEAVE / DISCONNECT
        // ──────────────────────────────────────────────
        socket.on('leaveRoom', () => {
            handleLeave(socket.id, socket.roomId, io);
            socket.roomId = null;
        });

        socket.on('disconnect', () => {
            console.log(`[WORDLECHAIN] Disconnect: ${socket.id}`);
            const rc = socket.roomId;
            if (!rc || !rooms[rc]) return;
            const room = rooms[rc];
            const player = room.players.find(p => p.id === socket.id);
            if (player) {
                player.disconnected = true;
                player.disconnectTimeout = setTimeout(() => {
                    if (rooms[rc]) handleLeave(socket.id, rc, io);
                }, 60000);

                io.to(rc).emit('playerDisconnected', {
                    playerId: socket.id,
                    nickname: player.nickname,
                    players: sanitizePlayers(room)
                });

                if (room.gameState.status === 'playing') {
                    const currentP = getCurrentPlayer(room);
                    if (currentP && currentP.id === socket.id) {
                        clearTurnTimer(room);
                        io.to(rc).emit('error', `${player.nickname} disconnected, turn skipped.`);
                        advanceToNextPlayer(room);

                        if (!checkGameOver(room, io)) {
                            io.to(rc).emit('prefixSet', {
                                prefix: room.gameState.currentPrefix,
                                currentPlayer: getCurrentPlayer(room),
                                players: sanitizePlayers(room)
                            });
                            startTurnTimer(room, io);
                        }
                    }
                } else if (room.gameState.status === 'pickLetter' || room.gameState.status === 'pickingAfterTimeout') {
                    if (room.gameState.letterPicker === socket.id) {
                        clearTurnTimer(room);
                        const randomVowel = 'AEIOU'[Math.floor(Math.random() * 5)];
                        room.gameState.currentPrefix = randomVowel;
                        room.gameState.status = 'playing';

                        io.to(rc).emit('error', `${player.nickname} disconnected, auto-picking letter.`);

                        if (room.gameState.status === 'pickingAfterTimeout') {
                            advanceToNextPlayer(room);
                        }

                        if (!checkGameOver(room, io)) {
                            io.to(rc).emit('prefixSet', {
                                prefix: randomVowel,
                                currentPlayer: getCurrentPlayer(room),
                                players: sanitizePlayers(room),
                                autoGenerated: true
                            });
                            startTurnTimer(room, io);
                        }
                    }
                }
            }
        });
    });

    // ─── Internal Helpers ────────────────────────────────────

    function getRoom(socket) {
        return rooms[socket.roomId] || null;
    }

    function roomCode(socket) {
        return socket.roomId;
    }

    function sanitizePlayers(room) {
        return room.players.map(p => ({
            id: p.id,
            nickname: p.nickname,
            lives: p.lives,
            alive: p.alive,
            disconnected: p.disconnected || false
        }));
    }

    function getFullState(room, socketId) {
        return {
            roomCode: room.code,
            isHost: room.host === socketId,
            gameState: {
                status: room.gameState.status,
                currentPrefix: room.gameState.currentPrefix,
                currentPlayer: getCurrentPlayer(room),
                wordsPlayed: room.gameState.wordsPlayed,
                lastWord: room.gameState.lastWord
            },
            players: sanitizePlayers(room)
        };
    }

    function getCurrentPlayer(room) {
        const alivePlayers = room.players.filter(p => p.alive);
        if (alivePlayers.length === 0) return null;
        const idx = room.gameState.currentPlayerIndex % alivePlayers.length;
        const p = alivePlayers[idx];
        return { id: p.id, nickname: p.nickname };
    }

    function getAlivePlayerByIndex(room, index) {
        const alivePlayers = room.players.filter(p => p.alive);
        if (alivePlayers.length === 0) return null;
        return alivePlayers[index % alivePlayers.length];
    }

    function advanceToNextPlayer(room) {
        const alivePlayers = room.players.filter(p => p.alive);
        if (alivePlayers.length <= 1) return;

        let attempts = 0;
        do {
            room.gameState.currentPlayerIndex = (room.gameState.currentPlayerIndex + 1) % alivePlayers.length;
            attempts++;
        } while (alivePlayers[room.gameState.currentPlayerIndex].disconnected && attempts < alivePlayers.length);
    }

    function startTurnTimer(room, io) {
        clearTurnTimer(room);
        const TURN_SECONDS = 13;
        room.gameState.turnDeadline = Date.now() + TURN_SECONDS * 1000;

        io.to(room.code).emit('turnStarted', {
            currentPlayer: getCurrentPlayer(room),
            prefix: room.gameState.currentPrefix,
            deadline: room.gameState.turnDeadline,
            seconds: TURN_SECONDS
        });

        room.gameState.turnTimer = setTimeout(() => {
            handleTimeout(room, io);
        }, TURN_SECONDS * 1000);
    }

    function clearTurnTimer(room) {
        if (room.gameState.turnTimer) {
            clearTimeout(room.gameState.turnTimer);
            room.gameState.turnTimer = null;
        }
    }

    function handleTimeout(room, io) {
        const currentP = getAlivePlayerByIndex(room, room.gameState.currentPlayerIndex);
        if (!currentP) return;

        // -1 life for timeout
        currentP.lives--;
        const eliminated = currentP.lives <= 0;
        if (eliminated) currentP.alive = false;

        io.to(room.code).emit('turnTimeout', {
            playerId: currentP.id,
            playerNickname: currentP.nickname,
            lives: currentP.lives,
            eliminated,
            players: sanitizePlayers(room)
        });

        if (checkGameOver(room, io)) return;

        // The timed-out player picks the starting letter for the next opponent
        // But if they were eliminated, the next alive player gets to pick
        if (eliminated) {
            // Move to next player and they just get to play with a random letter
            advanceToNextPlayer(room);
            const nextP = getCurrentPlayer(room);
            if (!nextP) return;
            // Auto-pick a random vowel to keep the game going
            const randomVowel = 'AEIOU'[Math.floor(Math.random() * 5)];
            room.gameState.currentPrefix = randomVowel;
            room.gameState.status = 'playing';

            io.to(room.code).emit('prefixSet', {
                prefix: randomVowel,
                currentPlayer: nextP,
                players: sanitizePlayers(room),
                autoGenerated: true
            });
            startTurnTimer(room, io);
        } else {
            // Player is still alive, they pick the letter for the next opponent
            room.gameState.status = 'pickingAfterTimeout';
            room.gameState.letterPicker = currentP.id;

            io.to(room.code).emit('awaitingLetterPick', {
                pickerId: currentP.id,
                pickerNickname: currentP.nickname
            });

            // Give 10 seconds to pick, else auto-pick
            room.gameState.turnTimer = setTimeout(() => {
                if (room.gameState.status !== 'pickingAfterTimeout') return;
                const randomVowel = 'AEIOU'[Math.floor(Math.random() * 5)];
                room.gameState.currentPrefix = randomVowel;
                room.gameState.status = 'playing';

                advanceToNextPlayer(room);

                io.to(room.code).emit('prefixSet', {
                    prefix: randomVowel,
                    currentPlayer: getCurrentPlayer(room),
                    players: sanitizePlayers(room),
                    autoGenerated: true
                });
                if (!checkGameOver(room, io)) {
                    startTurnTimer(room, io);
                }
            }, 10000);
        }
    }

    function checkGameOver(room, io) {
        const alive = room.players.filter(p => p.alive);
        if (alive.length <= 1) {
            clearTurnTimer(room);
            room.gameState.status = 'ended';
            const winner = alive[0] || null;

            io.to(room.code).emit('gameOver', {
                winnerId: winner ? winner.id : null,
                winnerNickname: winner ? winner.nickname : null,
                players: sanitizePlayers(room)
            });

            console.log(`[WORDLECHAIN] Game over in ${room.code}. Winner: ${winner ? winner.nickname : 'none'}`);
            return true;
        }
        return false;
    }

    function handleLeave(playerId, rc, io) {
        if (!rc || !rooms[rc]) return;
        const room = rooms[rc];

        room.players = room.players.filter(p => p.id !== playerId);

        if (room.players.length === 0) {
            clearTurnTimer(room);
            delete rooms[rc];
            console.log(`[WORDLECHAIN] Room ${rc} deleted — no players left`);
            return;
        }

        // Reassign host
        if (playerId === room.host) {
            room.host = room.players[0].id;
            io.to(rc).emit('newHost', {
                hostId: room.host,
                hostNickname: room.players[0].nickname
            });
        }

        // If game is in progress, check if we need to adjust turn
        if (room.gameState.status === 'playing' || room.gameState.status === 'pickingAfterTimeout') {
            const alive = room.players.filter(p => p.alive);
            if (alive.length <= 1) {
                checkGameOver(room, io);
                return;
            }
            // Fix currentPlayerIndex
            room.gameState.currentPlayerIndex = room.gameState.currentPlayerIndex % alive.length;
        }

        io.to(rc).emit('playerLeft', {
            playerId,
            players: sanitizePlayers(room)
        });
    }
}

module.exports = initWordleChain;
