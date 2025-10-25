// GameRoom class - manages game state for a multiplayer room
const { SeededRNG } = require('../core/seededRNG.js');
const { ServerEnvironment, ServerEnvironmentLobby } = require('../environment/serverEnvironment.js');
const { SERVER_CONFIG } = require('../core/serverConfig.js');

// Note: DirectorClass and io will be injected via setGlobalDependencies
let DirectorClass = null;
let io = null;

// Dependency injection for Director and Socket.IO
function setGlobalDependencies(directorClass, socketIo) {
    DirectorClass = directorClass;
    io = socketIo;
}

class GameRoom {
    constructor(roomId) {
        this.id = roomId;
        this.players = new Map();
        this.lastTick = Date.now();
        this.tickCount = 0;
        this.boundary = 1000; // default to lobby boundary, updated when players join
        this.scene = 'lobby'; // default scene type
        
        // Generate deterministic world seed for synchronized world generation
        this.worldSeed = Math.floor(Math.random() * 1000000000);
        console.log(`[SEED] Generated world seed for room "${roomId}":`, this.worldSeed);
        
        // Create server-side environment for collision detection based on scene
        this.environment = this._createEnvironmentForScene(this.scene);
        console.log(`[ROOM] Created server environment for scene "${this.scene}" with ${this.environment.obstacles.length} obstacles, boundary: ${this.boundary}`);
        
        // Ready timer state synchronization
        this.readyTimer = {
            started: false,
            completed: false,
            timeTotal: 10.0,
            timeLeft: 0,
            startedBy: null
        };

        // Chest state per room: id -> { id, x, y, variant, opening, opened, timeTotal, timeLeft, startedBy, drops }
        this.chests = new Map();
        
        // Server-authoritative ground items (inventory drops) per room
        this.groundItems = new Map(); // id -> { id, x, y, vx, vy, label, rarityName, color }
        this.nextItemId = 1;
        
        // Server-authoritative target dummy for weapon testing
        this.targetDummy = null;
        
        // Server-authoritative ambient NPCs for lobby
        this.ambientNpcs = [];
        this.ambientSpawned = false; // Prevent race condition on concurrent joins
        
        // Server-authoritative level spawns (chests, npc placements)
        this.levelSpawns = null;
        
        // Server-authoritative enemies (spawn locations only for now)
        this.enemies = new Map(); // id -> { id, x, y, type }
        this.nextEnemyId = 1;

        // Enemy networking/movement mode (authoritative once in level)
        this.enemyNetMode = 'spawnOnly'; // 'spawnOnly' | 'authoritative'
        this.ENEMY_BROADCAST_HZ = SERVER_CONFIG.ENEMY_BROADCAST_HZ;
        this._enemyBroadcastIntervalMs = 1000 / this.ENEMY_BROADCAST_HZ;
        this._nextEnemyBroadcastTime = 0;
        this._enemyDirectors = new Map(); // playerId -> Director instance
        this._enemyIdMap = new Map(); // serverId (string) -> numeric id for Director
        this._enemyIdCounter = 1;
        
        // Active boomer puke pools in the room (server-authoritative)
        // Each: { x, y, radius, ttl }
        this.boomerPools = [];
        
        // Active enemy projectiles in the room (server-authoritative)
        // Each: { x, y, vx, vy, radius, damage, life, maxLife }
        this.enemyProjectiles = [];
        
        // Start room simulation loop with drift-aware scheduling
        this._destroyed = false;
        this._tickIntervalMs = 1000 / SERVER_CONFIG.TICK_RATE;
        this._broadcastIntervalMs = 1000 / SERVER_CONFIG.BROADCAST_RATE;
        this._tickHandle = null;
        this._broadcastHandle = null;
        this._nextTickTime = null;
        this._nextBroadcastTime = null;

        this.tick();
        this._nextTickTime = Date.now() + this._tickIntervalMs;
        this._scheduleTickLoop();

        this._nextBroadcastTime = Date.now() + this._broadcastIntervalMs;
        this._scheduleBroadcastLoop();
    }

    _scheduleTickLoop() {
        if (this._destroyed) return;
        const run = () => {
            this._tickHandle = null;
            if (this._destroyed) return;
            this.tick();
            const now = Date.now();
            if (!Number.isFinite(this._nextTickTime)) {
                this._nextTickTime = now + this._tickIntervalMs;
            }
            while (this._nextTickTime <= now) {
                this._nextTickTime += this._tickIntervalMs;
            }
            const delay = Math.max(0, this._nextTickTime - now);
            this._tickHandle = setTimeout(run, delay);
        };
        const delay = Math.max(0, this._nextTickTime - Date.now());
        this._tickHandle = setTimeout(run, delay);
    }

    _scheduleBroadcastLoop() {
        if (this._destroyed) return;
        const run = () => {
            this._broadcastHandle = null;
            if (this._destroyed) return;
            this.broadcastGameState();
            const now = Date.now();
            if (!Number.isFinite(this._nextBroadcastTime)) {
                this._nextBroadcastTime = now + this._broadcastIntervalMs;
            }
            while (this._nextBroadcastTime <= now) {
                this._nextBroadcastTime += this._broadcastIntervalMs;
            }
            const delay = Math.max(0, this._nextBroadcastTime - now);
            this._broadcastHandle = setTimeout(run, delay);
        };
        const delay = Math.max(0, this._nextBroadcastTime - Date.now());
        this._broadcastHandle = setTimeout(run, delay);
    }

    sendRoomSnapshot(socket) {
        if (!socket) return;
        socket.emit('roomSnapshot', {
            boundary: this.boundary,
            scene: this.scene,
            obstacles: this.environment?.obstacles || [],
            readyTimer: {
                started: this.readyTimer.started,
                completed: this.readyTimer.completed,
                timeLeft: this.readyTimer.timeLeft,
                timeTotal: this.readyTimer.timeTotal,
                startedBy: this.readyTimer.startedBy
            },
            groundItems: Array.from(this.groundItems.values()),
            targetDummy: this.targetDummy,
            ambientNpcs: this.ambientNpcs,
            levelSpawns: this.levelSpawns,
            enemies: Array.from(this.enemies.values())
        });
    }

    emitReadyTimerState(targetSocket) {
        const payload = {
            started: this.readyTimer.started,
            completed: this.readyTimer.completed,
            timeLeft: this.readyTimer.timeLeft,
            timeTotal: this.readyTimer.timeTotal,
            startedBy: this.readyTimer.startedBy
        };
        if (targetSocket) targetSocket.emit('readyTimerUpdate', payload);
        else io.to(this.id).emit('readyTimerUpdate', payload);
    }

    broadcastAmbientNpcs() {
        io.to(this.id).emit('ambientNpcsSync', this.ambientNpcs);
    }

    // Target dummy management
    updateTargetDummy(deltaTime) {
        if (!this.targetDummy) return;
        // Simple placeholder: could handle regen or timers later
        // Keep within bounds if needed
        if (!Number.isFinite(this.targetDummy.x) || !Number.isFinite(this.targetDummy.y)) {
            this.targetDummy.x = 0;
            this.targetDummy.y = 0;
        }
    }

    createTargetDummy() {
        // Initialize or respawn target dummy at lobby upper-left corner by default
        const radius = 32;
        const healthMax = 5000;
        const b = Number.isFinite(this.boundary) ? this.boundary : 1000;
        let x = -b + radius + 100;
        let y = -b + radius + 100;
        // If blocked or outside bounds, nudge inward deterministically until clear
        try {
            const env = this.environment;
            if (env && (env.circleHitsAny || env.isInsideBounds)) {
                const isClear = (cx, cy) => {
                    if (env.isInsideBounds && !env.isInsideBounds(cx, cy, radius)) return false;
                    if (env.circleHitsAny && env.circleHitsAny(cx, cy, radius)) return false;
                    return true;
                };
                if (!isClear(x, y)) {
                    let found = false;
                    // Try a simple grid search inward from the corner
                    for (let step = 0; step < 20 && !found; step++) {
                        const offset = 40 + step * 30;
                        const candidates = [
                            { cx: x + offset, cy: y },
                            { cx: x, cy: y + offset },
                            { cx: x + offset, cy: y + offset },
                            { cx: x + offset * 1.5, cy: y + offset * 1.5 }
                        ];
                        for (let i = 0; i < candidates.length; i++) {
                            const c = candidates[i];
                            if (isClear(c.cx, c.cy)) { x = c.cx; y = c.cy; found = true; break; }
                        }
                    }
                }
            }
        } catch(_) {}
        this.targetDummy = {
            x,
            y,
            radius,
            healthMax,
            health: healthMax,
            alive: true
        };
        // Clear any existing DOT handle
        if (this._dummyDotHandle) {
            clearInterval(this._dummyDotHandle);
            this._dummyDotHandle = null;
        }
        io.to(this.id).emit('targetDummySpawned', {
            x: this.targetDummy.x,
            y: this.targetDummy.y,
            health: this.targetDummy.health,
            healthMax: this.targetDummy.healthMax,
            alive: this.targetDummy.alive
        });
    }

    damageTargetDummy(amount /* number */, byPlayerId /* string */) {
        if (!this.targetDummy || !this.targetDummy.alive) return;
        const dmg = Math.max(0, Number(amount) || 0);
        if (dmg <= 0) return;
        this.targetDummy.health = Math.max(0, this.targetDummy.health - dmg);
        if (this.targetDummy.health <= 0) {
            this.targetDummy.alive = false;
            // Stop DOT if running
            if (this._dummyDotHandle) {
                clearInterval(this._dummyDotHandle);
                this._dummyDotHandle = null;
            }
            io.to(this.id).emit('targetDummyDied', {});
        } else {
            io.to(this.id).emit('targetDummyDamaged', { health: this.targetDummy.health });
        }
    }

    applyDotToTargetDummy(dps /* number */, duration /* seconds */, byPlayerId /* string */) {
        if (!this.targetDummy || !this.targetDummy.alive) return;
        const ticksPerSecond = 10; // 100ms per tick
        const intervalMs = 1000 / ticksPerSecond;
        const totalTicks = Math.max(1, Math.round((Number(duration) || 0) * ticksPerSecond));
        const damagePerTick = Math.max(0, (Number(dps) || 0) / ticksPerSecond);
        // Stop any existing DOT to avoid stacking for now
        if (this._dummyDotHandle) {
            clearInterval(this._dummyDotHandle);
            this._dummyDotHandle = null;
        }
        let ticks = 0;
        this._dummyDotHandle = setInterval(() => {
            if (!this.targetDummy || !this.targetDummy.alive) {
                clearInterval(this._dummyDotHandle);
                this._dummyDotHandle = null;
                return;
            }
            this.damageTargetDummy(damagePerTick, byPlayerId);
            ticks++;
            if (ticks >= totalTicks) {
                clearInterval(this._dummyDotHandle);
                this._dummyDotHandle = null;
            }
        }, intervalMs);
    }

    // Helper method to create appropriate environment based on scene
    _createEnvironmentForScene(scene) {
        if (scene === 'lobby') {
            const env = new ServerEnvironmentLobby(this.worldSeed);
            env.boundary = this.boundary;
            return env;
        } else {
            // Default to level environment (ServerEnvironment)
            const env = new ServerEnvironment(this.worldSeed);
            env.boundary = this.boundary;
            return env;
        }
    }

    // Utility: simple deterministic RNG seeded by room seed and chest id
    _rng(seed) {
        let s = Math.max(1, Math.floor(seed) % 2147483647);
        return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
    }

    _hashChestId(id) {
        let h = 0; for (let i = 0; i < String(id).length; i++) { h = ((h << 5) - h) + String(id).charCodeAt(i); h |= 0; }
        return Math.abs(h);
    }

    _generateBrownDrops(chestId) {
        const labels = ['+MovSpd','+AtkSpd','+AtkPwr','+Armor','+HP','+Stm','+CritChan','+CritDmg'];
        const rarities = [
            { name: 'Common', color: '#ffffff' },
            { name: 'Uncommon', color: '#2ecc71' },
            { name: 'Rare', color: '#4da3ff' },
            { name: 'Epic', color: '#b26aff' },
            { name: 'Legendary', color: '#ffa64d' }
        ];
        // Seed RNG with room seed + chest hash
        const seed = (this.worldSeed || 1) + this._hashChestId(chestId);
        const rnd = this._rng(seed);
        const picks = [];
        const count = 10;
        for (let i = 0; i < count; i++) {
            const lab = labels[Math.floor(rnd() * labels.length)];
            const rPick = rnd();
            let rarityIdx = 0; // weighted
            if (rPick < 0.50) rarityIdx = 0; else if (rPick < 0.75) rarityIdx = 1; else if (rPick < 0.90) rarityIdx = 2; else if (rPick < 0.98) rarityIdx = 3; else rarityIdx = 4;
            const rar = rarities[rarityIdx];
            picks.push({ label: lab, rarityName: rar.name, color: rar.color });
        }
        return picks;
    }

    startChestOpening(socketId, data) {
        const id = data.chestId || `${Math.round(data.x)},${Math.round(data.y)}`;
        let chest = this.chests.get(id);
        if (!chest) {
            chest = { id, x: data.x || 0, y: data.y || 0, variant: data.variant || 'brown', opening: false, opened: false, timeTotal: 10.0, timeLeft: 0, startedBy: null, drops: [] };
            this.chests.set(id, chest);
        }
        if (chest.opened || chest.opening) return;
        if (chest.variant === 'brown') {
            // Immediate open, server-authoritative drops
            chest.opened = true;
            chest.opening = false;
            chest.drops = this._generateBrownDrops(id);
            
            // Create server-tracked ground items for chest loot (same as inventory drops)
            const groundItems = [];
            const base = this._rng((this.worldSeed || 1) + this._hashChestId(id))(); // Use seeded RNG for physics
            for (let i = 0; i < chest.drops.length; i++) {
                const drop = chest.drops[i];
                const itemId = `chest_${id}_${i}`;
                const ang = base * 2 * Math.PI + (i * (2 * Math.PI / Math.max(1, chest.drops.length)));
                
                // Find a clear position for this chest loot item
                const pos = this.findClearGroundPosition(chest.x, chest.y, ang);
                
                const groundItem = {
                    id: itemId,
                    x: pos.x,
                    y: pos.y,
                    vx: 0,
                    vy: 0,
                    label: drop.label,
                    rarityName: drop.rarityName,
                    color: drop.color
                };
                
                this.groundItems.set(itemId, groundItem);
                groundItems.push(groundItem);
            }
            
            io.to(this.id).emit('chestOpened', { 
                id: chest.id, 
                x: chest.x, 
                y: chest.y, 
                variant: chest.variant, 
                drops: chest.drops,
                groundItems: groundItems 
            });
        } else {
            // Gold chest: start timer and broadcast updates
            chest.opening = true;
            chest.opened = false;
            chest.timeTotal = Number.isFinite(data.timeTotal) ? data.timeTotal : 10.0;
            chest.timeLeft = chest.timeTotal;
            chest.startedBy = socketId;
            io.to(this.id).emit('chestTimerUpdate', { id: chest.id, x: chest.x, y: chest.y, variant: chest.variant, started: true, timeLeft: chest.timeLeft, timeTotal: chest.timeTotal, startedBy: socketId });
        }
    }
    
    addPlayer(socket, playerData) {
        const player = {
            id: socket.id,
            x: playerData.x || 0,
            y: playerData.y || 0,
            radius: playerData.radius || 20,
            speed: playerData.speed || 220,
            health: playerData.health || 100,
            healthMax: playerData.healthMax || 100,
            aimAngle: 0,
            lastInput: null,
            socket: socket,
            // Server-authoritative stamina system
            stamina: 100,
            staminaMax: 100,
            staminaDrainPerSecond: 10,
            staminaRechargePerSecond: 20,
            exhaustionTimer: 0,
            exhaustionCooldownSeconds: 4,
            mustReleaseShift: false,
            mustReleaseFire: false,
            isFiringWeapon4: false,
            // Ensnare state (Licker tentacle)
            _ensnaredTimer: 0,
            _ensnaredById: null,
            _ensnaredBy: new Map()
        };
        
        // FIXED: Players should join the room's current scene, not override it
        // Room scene is controlled by ready timer and explicit scene changes only
        // No individual player can override the room's scene during join
        
        // Note: Player joins the room's current scene and boundary
        console.log(`Player ${socket.id} joining room ${this.id} (scene: ${this.scene}, boundary: ${this.boundary})`);
        
        // Ensure environment boundary matches room boundary (server authority)
        if (this.environment) {
            this.environment.boundary = this.boundary;
        }
        
        this.players.set(socket.id, player);
        console.log(`Player ${socket.id} joined room ${this.id} (scene: ${this.scene}, boundary: ${this.boundary})`);
        
        // Send world seed immediately to new player for synchronized world generation
        socket.emit('worldSeed', { seed: this.worldSeed });
        console.log(`[SEED] Sent world seed ${this.worldSeed} to player ${socket.id} in room ${this.id}`);
        
        // Auto-create target dummy if in lobby scene and none exists
        if (this.scene === 'lobby' && !this.targetDummy) {
            console.log(`[TARGET_DUMMY] Auto-creating target dummy for lobby`);
            this.createTargetDummy();
        }
        
        // Auto-spawn ambient NPCs if in lobby scene and none exist
        if (this.scene === 'lobby' && this.ambientNpcs.length === 0) {
            console.log(`[AMBIENT_NPCs] Auto-spawning ambient NPCs for lobby`);
            this.spawnLobbyAmbientNpcs();
        }
        
        // Send full room snapshot and initial game state to new player
        this.sendRoomSnapshot(socket);
        socket.emit('gameState', this.getGameState());
        
        // Notify other players of new player
        socket.to(this.id).emit('playerJoined', {
            id: socket.id,
            x: player.x,
            y: player.y,
            radius: player.radius,
            health: player.health,
            healthMax: player.healthMax
        });
    }
    
    removePlayer(socketId) {
        if (this.players.has(socketId)) {
            this.players.delete(socketId);
            console.log(`Player ${socketId} left room ${this.id}`);

            // Notify other players
            io.to(this.id).emit('playerLeft', { id: socketId });

            // Clean up room if empty
            if (this.players.size === 0) {
                this.cleanup();
                // Note: Room deletion is handled by server.js
                return true; // Signal that room should be deleted
            }
        }
        return false;
    }

    updatePlayerInput(socketId, input, serverDebugger) {
        const player = this.players.get(socketId);
        if (player && serverDebugger) {
            serverDebugger.playerInput(socketId, input);
            // Debug: Track input with enhanced movement debugging
            serverDebugger.serverMovementInput(socketId, input, Date.now());
            player.lastInput = {
                ...input,
                timestamp: Date.now()
            };
        } else if (player) {
            player.lastInput = {
                ...input,
                timestamp: Date.now()
            };
        }
    }
    
    tick(serverDebugger) {
        const tickStart = typeof process.hrtime === 'function' ? (typeof process.hrtime.bigint === 'function' ? process.hrtime.bigint() : process.hrtime()) : null;
        const now = Date.now();
        const deltaTime = (now - this.lastTick) / 1000;
        this.lastTick = now;
        this.tickCount++;
        
        // Update ready timer if active
        this.updateReadyTimer(deltaTime);
        
        // Update target dummy if exists
        this.updateTargetDummy(deltaTime);
        
        // Update player stamina and positions based on input
        for (const [id, player] of this.players) {
            if (player.lastInput) {
                this.updatePlayerStamina(player, player.lastInput, deltaTime);
                this.updatePlayerMovement(player, player.lastInput, deltaTime, serverDebugger);
            }
        }

        // Update gold chest timers
        for (const chest of this.chests.values()) {
            if (chest.opening && !chest.opened && chest.variant !== 'brown') {
                chest.timeLeft -= deltaTime;
                if (chest.timeLeft < 0) chest.timeLeft = 0;
                io.to(this.id).emit('chestTimerUpdate', { id: chest.id, x: chest.x, y: chest.y, variant: chest.variant, started: chest.timeLeft > 0, timeLeft: chest.timeLeft, timeTotal: chest.timeTotal, startedBy: chest.startedBy });
                if (chest.timeLeft <= 0) {
                    chest.opening = false;
                    chest.opened = true;
                    // Artifact drop descriptor (clients handle physics)
                    io.to(this.id).emit('chestOpened', { id: chest.id, x: chest.x, y: chest.y, variant: chest.variant, artifact: { vx: 160, vy: -220 } });
                    // Track artifact state on server for deterministic pickup/drop
                    chest.artifactCarriedBy = null;
                    chest.artifactPos = { x: chest.x, y: chest.y };
                }
            }
        }

        // Server-authoritative enemy movement (level only)
        if (this.scene === 'level' && this.enemyNetMode === 'authoritative') {
            this.updateEnemies(deltaTime);
            // Update boomer pools and apply slow to players
            this.updateBoomerPools(deltaTime);
            const nowMs = now; // reuse timestamp from above
            if (!Number.isFinite(this._nextEnemyBroadcastTime) || nowMs >= this._nextEnemyBroadcastTime) {
                this.broadcastEnemiesState();
                this._nextEnemyBroadcastTime = nowMs + this._enemyBroadcastIntervalMs;
            }
        }

        let tickDurationMs = 0;
        if (tickStart !== null) {
            if (typeof tickStart === 'bigint' && typeof process.hrtime.bigint === 'function') {
                tickDurationMs = Number(process.hrtime.bigint() - tickStart) / 1e6;
            } else if (Array.isArray(tickStart) && typeof process.hrtime === 'function') {
                const diff = process.hrtime(tickStart);
                tickDurationMs = diff[0] * 1e3 + diff[1] / 1e6;
            }
        }
        if (serverDebugger) {
            serverDebugger.roomTickTiming(this.id, deltaTime, tickDurationMs, SERVER_CONFIG.TICK_RATE);
        }
    }
    
    // Continue with remaining methods...
    // Due to size, I'll need to split this into multiple parts
}

module.exports = { GameRoom, setGlobalDependencies };
