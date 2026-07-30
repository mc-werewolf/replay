import {
    ButtonState,
    InputButton,
    world,
    type Player,
    type RawMessage,
    type Vector2,
    type Vector3,
} from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { router, type CanceledResult } from "@kairo-js/router";
import { properties } from "./properties";

type PlayerFormArgs = {
    readonly playerId?: unknown;
    readonly playerName?: unknown;
};

type GameStateLike = {
    readonly startedAtTick?: unknown;
    readonly startedAtUnixMs?: unknown;
    readonly players?: Record<string, {
        readonly playerId?: unknown;
        readonly name?: unknown;
        readonly roleId?: unknown;
        readonly factionId?: unknown;
    }>;
};

type StoredReplay = {
    readonly id: string;
    readonly version: 1;
    readonly startedAtUnixMs: number;
    readonly endedAtUnixMs: number;
    readonly durationTicks: number;
    readonly sampleIntervalTicks: number;
    readonly players: readonly ReplayPlayer[];
    readonly frames: readonly ReplayFrame[];
    readonly events: readonly ReplayEvent[];
};

type ReplayPlayer = {
    readonly id: string;
    readonly name: string;
    readonly roleId?: string;
    readonly factionId?: string;
};

type ReplayFrame = {
    readonly t: number;
    readonly p: readonly ReplayPlayerFrame[];
};

type ReplayPlayerFrame = [
    playerIndex: number,
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    jump: 0 | 1,
    sneak: 0 | 1,
    mx: number,
    mz: number,
];

type ReplayEvent = {
    readonly t: number;
    readonly type: string;
    readonly data?: unknown;
};

type ActiveRecording = {
    readonly id: string;
    readonly startedAtTick: number;
    readonly startedAtUnixMs: number;
    players: ReplayPlayer[];
    playerIndexes: Map<string, number>;
    frames: ReplayFrame[];
    events: ReplayEvent[];
    lastFrameKey: string;
    runId: number;
};

type DevToolsSessionSummary = {
    readonly players?: readonly DevToolsSimulatedPlayerSummary[];
};

type PublicServerSnapshot = {
    readonly gameStatus?: unknown;
    readonly connectedPlayers?: unknown;
    readonly startedAtUnixMs?: unknown;
    readonly endedAtUnixMs?: unknown;
};

type DevToolsSimulatedPlayerSummary = {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly isValid?: unknown;
};

const STORAGE_KEY = "werewolf-replay.records.v1";
const SAMPLE_INTERVAL_TICKS = 2;
const MAX_RECORDS = 20;
const MAX_FRAMES = 12_000;
const REGISTER_SETUP_ACTION_RETRY_TICKS = 20;
const REGISTER_SETUP_ACTION_MAX_ATTEMPTS = 20;
const PLAYBACK_INTERVAL_TICKS = 1;
const GAME_MANAGER_SNAPSHOT_POLL_TICKS = 20;

let records: StoredReplay[] = [];
let activeRecording: ActiveRecording | undefined;
let activePlaybackRunId: number | undefined;
let setupActionRegistered = false;
let runtimeEventsRegistered = false;
let gameManagerSnapshotMonitorRunId: number | undefined;

router.init(properties);

router.beforeEvents.startup.subscribe((ev) => {
    ev.addonApi.register("werewolf-replay:openReplayForm", openReplayFormLater);
    ev.addonApi.register("werewolf-replay:replays", openReplayFormLater);
    ev.addonApi.register("werewolf-replay:list", listReplays);
    ev.addonApi.register("werewolf-replay:get", getReplay);
    ev.addonApi.register("werewolf-replay:delete", deleteReplay);

    ev.addonEvents.on<GameStateLike>("werewolf-gamemanager", "werewolf:beforeGameStart", startRecording);
    ev.addonEvents.on("werewolf-gamemanager", "werewolf:gameEnded", (payload) => stopRecording("gameEnded", payload));
    ev.addonEvents.on("werewolf-gamemanager", "werewolf:gameForceEnded", (payload) => stopRecording("gameForceEnded", payload));
    ev.addonEvents.on("werewolf-gamemanager", "werewolf:playerKilled", (payload) => recordEvent("playerKilled", payload));
    ev.addonEvents.on("werewolf-gamemanager", "werewolf:actionApplied", (payload) => recordEvent("actionApplied", payload));
});

router.afterEvents.addonActivate.subscribe(() => {
    restoreReplays().catch((err) => {
        console.warn("[werewolf-replay] Failed to restore replays:", err);
    });
    void registerGameManagerSetupAction();
    registerRuntimeEvents();
    startGameManagerSnapshotMonitor();
});

function registerRuntimeEvents(): void {
    if (runtimeEventsRegistered) return;
    runtimeEventsRegistered = true;
    router.afterEvents.playerButtonInput.subscribe((ev) => {
        const recording = activeRecording;
        if (!recording) return;
        recording.events.push({
            t: Math.max(0, router.currentTick - recording.startedAtTick),
            type: "playerButtonInput",
            data: {
                playerId: getPlayerId(ev.player),
                playerName: ev.player.name,
                button: ev.button,
                state: ev.newButtonState,
            },
        });
    });
}

async function registerGameManagerSetupAction(attempt = 0): Promise<void> {
    if (setupActionRegistered) return;
    try {
        const result = await router.request("werewolf-gamemanager", "werewolf:registerSetupFormAction", {
            id: "werewolf-replay:replays",
            label: "werewolf-replay.setup.label",
            description: "werewolf-replay.setup.description",
            order: 850,
            apiName: "werewolf-replay:openReplayForm",
        });
        if (isCanceledResult(result)) {
            scheduleSetupActionRegistrationRetry(attempt);
            return;
        }
        setupActionRegistered = true;
    } catch (err) {
        if (attempt >= REGISTER_SETUP_ACTION_MAX_ATTEMPTS) {
            console.warn("[werewolf-replay] Failed to register GameManager setup action:", err);
        }
        scheduleSetupActionRegistrationRetry(attempt);
    }
}

function scheduleSetupActionRegistrationRetry(attempt: number): void {
    if (attempt >= REGISTER_SETUP_ACTION_MAX_ATTEMPTS) return;
    router.runTimeout(() => {
        void registerGameManagerSetupAction(attempt + 1);
    }, REGISTER_SETUP_ACTION_RETRY_TICKS);
}

function openReplayFormLater(args: PlayerFormArgs): void {
    router.runTimeout(() => {
        void syncRecordingWithGameManagerSnapshot();
        openReplayForm(args).catch((err) => {
            console.warn("[werewolf-replay] Failed to open replay form:", err);
        });
    }, 1);
}

function startGameManagerSnapshotMonitor(): void {
    if (gameManagerSnapshotMonitorRunId !== undefined) return;
    gameManagerSnapshotMonitorRunId = router.runInterval(() => {
        void syncRecordingWithGameManagerSnapshot();
    }, GAME_MANAGER_SNAPSHOT_POLL_TICKS);
}

async function syncRecordingWithGameManagerSnapshot(): Promise<void> {
    let snapshot: PublicServerSnapshot | undefined;
    try {
        const result = await router.request<PublicServerSnapshot>(
            "werewolf-gamemanager",
            "werewolf:getPublicServerSnapshot",
            undefined,
            { timeout: 5 },
        );
        if (isCanceledResult(result)) return;
        snapshot = result;
    } catch {
        return;
    }

    if (snapshot?.gameStatus === "running") {
        if (!activeRecording) startRecordingFromWorldSnapshot(snapshot);
        return;
    }

    if (activeRecording) {
        stopRecording("gameManagerSnapshot", snapshot);
    }
}

function startRecording(state: GameStateLike): void {
    stopActiveRecordingInterval();

    const startedAtTick = typeof state.startedAtTick === "number" ? state.startedAtTick : router.currentTick;
    const startedAtUnixMs = typeof state.startedAtUnixMs === "number" ? state.startedAtUnixMs : Date.now();
    const players = Object.values(state.players ?? {}).flatMap(toReplayPlayer);
    const playerIndexes = new Map(players.map((player, index) => [player.id, index]));

    activeRecording = {
        id: `${startedAtUnixMs}-${Math.floor(Math.random() * 1_000_000)}`,
        startedAtTick,
        startedAtUnixMs,
        players,
        playerIndexes,
        frames: [],
        events: [{
            t: 0,
            type: "beforeGameStart",
            data: {
                playerCount: players.length,
            },
        }],
        lastFrameKey: "",
        runId: router.runInterval(recordFrame, SAMPLE_INTERVAL_TICKS),
    };
    recordFrame();
    console.warn(`[werewolf-replay] Recording started: ${players.length} players`);
}

function startRecordingFromWorldSnapshot(snapshot: PublicServerSnapshot): void {
    const startedAtUnixMs = typeof snapshot.startedAtUnixMs === "number" ? snapshot.startedAtUnixMs : Date.now();
    const players = world.getPlayers().map((player) => ({
        id: getPlayerId(player),
        name: player.name,
    }));
    const playerIndexes = new Map(players.map((player, index) => [player.id, index]));

    activeRecording = {
        id: `${startedAtUnixMs}-${Math.floor(Math.random() * 1_000_000)}`,
        startedAtTick: router.currentTick,
        startedAtUnixMs,
        players,
        playerIndexes,
        frames: [],
        events: [{
            t: 0,
            type: "gameManagerSnapshot",
            data: {
                playerCount: players.length,
                reason: "fallback-start",
            },
        }],
        lastFrameKey: "",
        runId: router.runInterval(recordFrame, SAMPLE_INTERVAL_TICKS),
    };
    recordFrame();
    console.warn(`[werewolf-replay] Recording started from GameManager snapshot: ${players.length} players`);
}

function stopRecording(type: string, payload: unknown): void {
    const recording = activeRecording;
    if (!recording) return;

    recordFrame();
    recordEvent(type, payload);
    stopActiveRecordingInterval();

    const replay: StoredReplay = {
        id: recording.id,
        version: 1,
        startedAtUnixMs: recording.startedAtUnixMs,
        endedAtUnixMs: Date.now(),
        durationTicks: Math.max(0, router.currentTick - recording.startedAtTick),
        sampleIntervalTicks: SAMPLE_INTERVAL_TICKS,
        players: recording.players,
        frames: recording.frames,
        events: recording.events,
    };

    records = [replay, ...records].slice(0, MAX_RECORDS);
    activeRecording = undefined;
    saveReplays();
    console.warn(`[werewolf-replay] Recording saved: ${replay.id}, frames=${replay.frames.length}`);
}

function stopActiveRecordingInterval(): void {
    if (activeRecording?.runId !== undefined) {
        router.clearRun(activeRecording.runId);
    }
}

function recordEvent(type: string, payload: unknown): void {
    const recording = activeRecording;
    if (!recording) return;
    recording.events.push({
        t: Math.max(0, router.currentTick - recording.startedAtTick),
        type,
        data: summarizeEventPayload(payload),
    });
}

function recordFrame(): void {
    const recording = activeRecording;
    if (!recording || recording.frames.length >= MAX_FRAMES) return;

    const framePlayers: ReplayPlayerFrame[] = [];
    for (const player of world.getPlayers()) {
        const playerIndex = resolvePlayerIndex(recording, player);
        if (playerIndex === undefined) continue;
        const frame = samplePlayerFrame(playerIndex, player);
        if (frame) framePlayers.push(frame);
    }

    if (framePlayers.length === 0) return;

    framePlayers.sort((a, b) => a[0] - b[0]);
    const frameKey = JSON.stringify(framePlayers);
    if (frameKey === recording.lastFrameKey) return;

    recording.lastFrameKey = frameKey;
    recording.frames.push({
        t: Math.max(0, router.currentTick - recording.startedAtTick),
        p: framePlayers,
    });
}

function resolvePlayerIndex(recording: ActiveRecording, player: Player): number | undefined {
    const id = getPlayerId(player);
    const directIndex = recording.playerIndexes.get(id);
    if (directIndex !== undefined) return directIndex;

    const byNameIndex = recording.players.findIndex((recordedPlayer) => recordedPlayer.name === player.name);
    if (byNameIndex >= 0) return byNameIndex;

    const nextIndex = recording.players.length;
    recording.players.push({ id, name: player.name });
    recording.playerIndexes.set(id, nextIndex);
    return nextIndex;
}

function samplePlayerFrame(playerIndex: number, player: Player): ReplayPlayerFrame | undefined {
    try {
        const location = player.location;
        const rotation = player.getRotation();
        const movement = getMovementVector(player);
        return [
            playerIndex,
            roundPosition(location.x),
            roundPosition(location.y),
            roundPosition(location.z),
            roundRotation(rotation.x),
            roundRotation(rotation.y),
            isJumping(player) ? 1 : 0,
            isSneaking(player) ? 1 : 0,
            roundInput(movement.x),
            roundInput(movement.y),
        ];
    } catch {
        return undefined;
    }
}

async function openReplayForm(args: PlayerFormArgs): Promise<void> {
    const player = findTargetPlayer(args);
    if (!player) {
        throw new Error("[werewolf-replay] Target player was not found");
    }

    const form = new ActionFormData()
        .title("Werewolf Replay")
        .body(formatReplaySummary())
        .button("Replay list")
        .button("Play latest replay")
        .button(activePlaybackRunId === undefined ? "Stop playback" : "Stop playback")
        .button("Close");

    const response = await form.show(player);
    if (response.canceled || response.selection === undefined) return;

    if (response.selection === 0) {
        await openReplayListForm(player);
        return;
    }
    if (response.selection === 1) {
        const latest = records[0];
        if (!latest) {
            player.sendMessage("[werewolf-replay] No replay has been recorded yet.");
            return;
        }
        await startPlayback(latest, player);
        return;
    }
    if (response.selection === 2) {
        stopPlayback();
        player.sendMessage("[werewolf-replay] Playback stopped.");
    }
}

async function openReplayListForm(player: Player): Promise<void> {
    if (records.length === 0) {
        const form = new ActionFormData()
            .title("Werewolf Replay")
            .body("No replay has been recorded yet.")
            .button("Close");
        await form.show(player);
        return;
    }

    const actions: StoredReplay[] = [];
    const form = new ActionFormData().title("Werewolf Replay");
    for (const record of records) {
        form.button(formatReplayButton(record));
        actions.push(record);
    }
    form.button("Close");

    const response = await form.show(player);
    if (response.canceled || response.selection === undefined) return;

    const record = actions[response.selection];
    if (!record) return;
    await openReplayDetailForm(player, record);
}

async function openReplayDetailForm(player: Player, record: StoredReplay): Promise<void> {
    const form = new ActionFormData()
        .title("Werewolf Replay")
        .body(formatReplayDetail(record))
        .button("Play")
        .button("Delete")
        .button("Close");

    const response = await form.show(player);
    if (response.canceled || response.selection === undefined) return;
    if (response.selection === 0) {
        await startPlayback(record, player);
        return;
    }
    if (response.selection === 1) {
        deleteReplay({ id: record.id });
        player.sendMessage(`[werewolf-replay] Deleted replay ${record.id}.`);
    }
}

async function startPlayback(record: StoredReplay, player: Player): Promise<void> {
    stopPlayback();

    const playbackPlayers = await resolvePlaybackPlayers(record, player);
    if (!playbackPlayers) return;

    let frameIndex = 0;
    const playbackStartedAtTick = router.currentTick;
    activePlaybackRunId = router.runInterval(() => {
        const elapsedTicks = router.currentTick - playbackStartedAtTick;

        while (true) {
            const frame = record.frames[frameIndex];
            if (!frame || frame.t > elapsedTicks) break;
            applyReplayFrame(frame, playbackPlayers);
            frameIndex += 1;
        }

        if (frameIndex >= record.frames.length && elapsedTicks >= record.durationTicks) {
            stopPlayback();
            player.sendMessage("[werewolf-replay] Playback finished.");
        }
    }, PLAYBACK_INTERVAL_TICKS);

    player.sendMessage(`[werewolf-replay] Playback started: ${record.players.length} recorded players, ${record.frames.length} frames.`);
}

async function resolvePlaybackPlayers(record: StoredReplay, player: Player): Promise<Player[] | undefined> {
    const session = await getDevToolsSession();
    if (!session?.players || session.players.length === 0) {
        player.sendMessage("[werewolf-replay] Spawn simulated players from Dev Tools before playback.");
        return undefined;
    }

    let simulatedPlayers = session.players.filter((candidate) => candidate.isValid !== false);
    if (simulatedPlayers.length < record.players.length) {
        const missing = record.players.length - simulatedPlayers.length;
        await tryAddSimulatedPlayers(missing);
        const refreshed = await getDevToolsSession();
        simulatedPlayers = refreshed?.players?.filter((candidate) => candidate.isValid !== false) ?? simulatedPlayers;
    }

    if (simulatedPlayers.length < record.players.length) {
        player.sendMessage(`[werewolf-replay] Need ${record.players.length} simulated players, but only ${simulatedPlayers.length} are available.`);
        return undefined;
    }

    return simulatedPlayers
        .slice(0, record.players.length)
        .map((candidate) => findWorldPlayerBySummary(candidate))
        .filter((candidate): candidate is Player => candidate !== undefined);
}

function applyReplayFrame(frame: ReplayFrame, playbackPlayers: readonly Player[]): void {
    const dimension = world.getDimension("overworld");
    for (const playerFrame of frame.p) {
        const player = playbackPlayers[playerFrame[0]];
        if (!player) continue;
        try {
            player.teleport(
                {
                    x: playerFrame[1],
                    y: playerFrame[2],
                    z: playerFrame[3],
                },
                {
                    dimension,
                    rotation: {
                        x: playerFrame[4],
                        y: playerFrame[5],
                    },
                    keepVelocity: false,
                },
            );
            player.isSneaking = playerFrame[7] === 1;
        } catch (err) {
            console.warn(`[werewolf-replay] Failed to apply replay frame for "${player.name}":`, err);
        }
    }
}

function stopPlayback(): void {
    if (activePlaybackRunId === undefined) return;
    router.clearRun(activePlaybackRunId);
    activePlaybackRunId = undefined;
}

function listReplays(): readonly StoredReplay[] {
    return records;
}

function getReplay(args: { readonly id?: unknown }): StoredReplay | undefined {
    if (typeof args.id !== "string") return undefined;
    return records.find((record) => record.id === args.id);
}

function deleteReplay(args: { readonly id?: unknown }): boolean {
    if (typeof args.id !== "string") return false;
    const before = records.length;
    records = records.filter((record) => record.id !== args.id);
    if (records.length === before) return false;
    saveReplays();
    return true;
}

async function restoreReplays(): Promise<void> {
    const stored = await router.load<unknown>(STORAGE_KEY);
    if (!Array.isArray(stored)) return;
    records = stored.filter(isStoredReplay).slice(0, MAX_RECORDS);
}

function saveReplays(): void {
    router.save(STORAGE_KEY, records).catch((err) => {
        console.warn("[werewolf-replay] Failed to save replays:", err);
    });
}

async function getDevToolsSession(): Promise<DevToolsSessionSummary | undefined> {
    try {
        const result = await router.request<DevToolsSessionSummary | undefined>(
            "werewolf-dev-tools",
            "werewolf-dev-tools:simulatedPlayers.list",
            undefined,
            { timeout: 5 },
        );
        if (isCanceledResult(result)) return undefined;
        return result;
    } catch {
        return undefined;
    }
}

async function tryAddSimulatedPlayers(count: number): Promise<void> {
    try {
        await router.request(
            "werewolf-dev-tools",
            "werewolf-dev-tools:simulatedPlayers.add",
            { count },
            { timeout: 20 },
        );
    } catch {
        // Playback will report the remaining shortage after refreshing the session.
    }
}

function findWorldPlayerBySummary(summary: DevToolsSimulatedPlayerSummary): Player | undefined {
    return world.getPlayers().find((player) =>
        matchesUnknownString(summary.id, getPlayerId(player))
        || matchesUnknownString(summary.id, player.name)
        || matchesUnknownString(summary.name, getPlayerId(player))
        || matchesUnknownString(summary.name, player.name)
    );
}

function toReplayPlayer(player: NonNullable<GameStateLike["players"]>[string]): ReplayPlayer[] {
    const id = typeof player.playerId === "string" && player.playerId.trim().length > 0 ? player.playerId : undefined;
    const name = typeof player.name === "string" && player.name.trim().length > 0 ? player.name : id;
    if (!id || !name) return [];
    return [{
        id,
        name,
        ...(typeof player.roleId === "string" ? { roleId: player.roleId } : {}),
        ...(typeof player.factionId === "string" ? { factionId: player.factionId } : {}),
    }];
}

function summarizeEventPayload(payload: unknown): unknown {
    if (typeof payload !== "object" || payload === null) return payload;
    const record = payload as Record<string, unknown>;
    return {
        ...(Array.isArray(record.winnerFactionIds) ? { winnerFactionIds: record.winnerFactionIds } : {}),
        ...(typeof record.playerId === "string" ? { playerId: record.playerId } : {}),
        ...(typeof record.killerId === "string" ? { killerId: record.killerId } : {}),
        ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
        ...(typeof record.action === "object" ? { action: record.action } : {}),
        ...(typeof record.applied === "boolean" ? { applied: record.applied } : {}),
    };
}

function findTargetPlayer(args: PlayerFormArgs): Player | undefined {
    return world.getPlayers().find((player) =>
        player.id === args.playerId
        || player.name === args.playerName
    );
}

function formatReplaySummary(): string {
    return [
        activeRecording
            ? `Recording: ${activeRecording.frames.length} frames`
            : "Recording: idle",
        activePlaybackRunId === undefined ? "Playback: idle" : "Playback: running",
        `Saved replays: ${records.length}`,
    ].join("\n");
}

function formatReplayButton(record: StoredReplay): RawMessage {
    return {
        rawtext: [
            { text: formatReplayDate(record.startedAtUnixMs) },
            { text: `\n${record.players.length} players / ${record.frames.length} frames / ${formatDuration(record.durationTicks)}` },
        ],
    };
}

function formatReplayDetail(record: StoredReplay): string {
    return [
        `ID: ${record.id}`,
        `Started: ${formatReplayDate(record.startedAtUnixMs)}`,
        `Duration: ${formatDuration(record.durationTicks)}`,
        `Players: ${record.players.map((player) => player.name).join(", ")}`,
        `Frames: ${record.frames.length}`,
        `Events: ${record.events.length}`,
    ].join("\n");
}

function formatReplayDate(unixMs: number): string {
    return new Date(unixMs).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

function formatDuration(ticks: number): string {
    return `${Math.round(ticks / 20)}s`;
}

function getPlayerId(player: Player): string {
    const id = (player as { readonly id?: unknown }).id;
    if (typeof id === "string" && id.trim().length > 0) return id;
    return player.name;
}

function getMovementVector(player: Player): Vector2 {
    try {
        return player.inputInfo.getMovementVector();
    } catch {
        return { x: 0, y: 0 };
    }
}

function isJumping(player: Player): boolean {
    try {
        return player.inputInfo.getButtonState(InputButton.Jump) === ButtonState.Pressed || player.isJumping;
    } catch {
        return false;
    }
}

function isSneaking(player: Player): boolean {
    try {
        return player.inputInfo.getButtonState(InputButton.Sneak) === ButtonState.Pressed || player.isSneaking;
    } catch {
        return false;
    }
}

function roundPosition(value: number): number {
    return Math.round(value * 100) / 100;
}

function roundRotation(value: number): number {
    return Math.round(value * 10) / 10;
}

function roundInput(value: number): number {
    return Math.round(value * 100) / 100;
}

function matchesUnknownString(value: unknown, expected: string): boolean {
    return typeof value === "string" && value === expected;
}

function isStoredReplay(value: unknown): value is StoredReplay {
    if (typeof value !== "object" || value === null) return false;
    const replay = value as Partial<StoredReplay>;
    return replay.version === 1
        && typeof replay.id === "string"
        && typeof replay.startedAtUnixMs === "number"
        && typeof replay.endedAtUnixMs === "number"
        && typeof replay.durationTicks === "number"
        && typeof replay.sampleIntervalTicks === "number"
        && Array.isArray(replay.players)
        && Array.isArray(replay.frames)
        && Array.isArray(replay.events);
}

function isCanceledResult(value: unknown): value is CanceledResult {
    return typeof value === "object" && value !== null && "canceled" in value;
}
