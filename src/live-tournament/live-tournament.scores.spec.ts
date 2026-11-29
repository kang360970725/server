import { publishTournamentRound } from './live-tournament.scores';

it('publishes positive scores with rank movement and lists zero-score tickets in participation order without a rank', async () => {
    const score = (kills: number, elapsed: number | null = null) => ({ kills, firstKillElapsedMs: elapsed, firstKillAtMs: elapsed, forfeited: false });
    const entry = (id: number, kills: number, elapsed: number | null = null) => ({
        id, memberId: id, competitionName: `选手 ${id}`, onStageAt: new Date(id === 3 ? 5 : id),
        rounds: [
            { roundNumber: 1, publishedScore: score(kills, elapsed) },
            ...(id === 1 ? [{ roundNumber: 2, publishedScore: score(1, 40_012) }] : []),
        ],
    });
    const tx = {
        $queryRaw: jest.fn(),
        liveTournament: {
            findUnique: jest.fn().mockResolvedValue({
                id: 1, status: 'PUBLISHED', leaderboardSnapshot: { overall: [{ ticketId: 2, rank: 1 }] },
            }),
            update: jest.fn(),
        },
        liveTournamentEntry: {
            findUnique: jest.fn().mockResolvedValue({ tournamentId: 1 }),
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                usedAt: new Date(), status: 'SCORING',
                rounds: [{ roundNumber: 1, kills: 8, firstKillElapsedMs: null, firstKillAt: null, forfeited: false }],
            }),
            findMany: jest.fn().mockResolvedValue([entry(1, 8, 42_350), entry(2, 3, 65_000), entry(3, 0), entry(4, 0)]),
        },
        liveTournamentRound: { update: jest.fn() },
    };
    await publishTournamentRound(tx as any, 1, 1);
    const snapshot = tx.liveTournament.update.mock.calls[0][0].data.leaderboardSnapshot;
    expect(snapshot.overall).toEqual([
        expect.objectContaining({ ticketId: 1, rank: 1, points: 7, fastestScoreElapsedMs: 40_012, previousRank: null }),
        expect.objectContaining({ ticketId: 2, rank: 2, points: 3, previousRank: 1 }),
        expect.objectContaining({ ticketId: 4, rank: null, points: 0, previousRank: null }),
        expect.objectContaining({ ticketId: 3, rank: null, points: 0, previousRank: null }),
    ]);
    expect(snapshot.byKills).toEqual([
        expect.objectContaining({ ticketId: 1, rank: 1, kills: 8, roundNumber: 1 }),
        expect.objectContaining({ ticketId: 2, rank: 2, kills: 3 }),
    ]);
    expect(snapshot.byFirstKill).toEqual([
        expect.objectContaining({ ticketId: 1, rank: 1, firstKillElapsedMs: 40_012, roundNumber: 2 }),
        expect.objectContaining({ ticketId: 2, rank: 2, firstKillElapsedMs: 65_000 }),
    ]);
});

it('uses one member best complete attempt across every leaderboard', async () => {
    const score = (kills: number, elapsed: number) => ({kills, firstKillElapsedMs: elapsed, firstKillAtMs: elapsed, forfeited: false});
    const tx = {
        $queryRaw: jest.fn(),
        liveTournament: {
            findUnique: jest.fn().mockResolvedValue({id: 1, status: 'PUBLISHED', leaderboardSnapshot: null}),
            update: jest.fn(),
        },
        liveTournamentEntry: {
            findUnique: jest.fn().mockResolvedValue({tournamentId: 1}),
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                usedAt: new Date(), status: 'SCORING', rounds: [{roundNumber: 2, kills: 5}],
            }),
            findMany: jest.fn().mockResolvedValue([
                {
                    id: 1, memberId: 9, isRevival: false, competitionName: '选手', onStageAt: new Date(1),
                    rounds: [
                        {roundNumber: 1, publishedScore: score(8, 10_000)},
                        {roundNumber: 2, publishedScore: score(0, 0)},
                    ],
                },
                {
                    id: 2, memberId: 9, isRevival: true, competitionName: '选手', onStageAt: new Date(2),
                    rounds: [
                        {roundNumber: 1, publishedScore: score(5, 20_000)},
                        {roundNumber: 2, publishedScore: score(5, 30_000)},
                    ],
                },
            ]),
            update: jest.fn(),
        },
        liveTournamentRound: {update: jest.fn()},
    };
    await publishTournamentRound(tx as any, 2, 2);
    const snapshot = tx.liveTournament.update.mock.calls[0][0].data.leaderboardSnapshot;
    expect(snapshot.overall).toEqual([expect.objectContaining({ticketId: 2, points: 10})]);
    expect(snapshot.byKills).toEqual([expect.objectContaining({ticketId: 2, kills: 5})]);
    expect(snapshot.byFirstKill).toEqual([expect.objectContaining({ticketId: 2, firstKillElapsedMs: 20_000})]);
});

it('selects an equal-score revival attempt by its faster first score time', async () => {
    const score = (kills: number, elapsed: number) => ({kills, firstKillElapsedMs: elapsed, firstKillAtMs: elapsed, forfeited: false});
    const tx = {
        $queryRaw: jest.fn(),
        liveTournament: {
            findUnique: jest.fn().mockResolvedValue({id: 1, status: 'PUBLISHED', leaderboardSnapshot: null}),
            update: jest.fn(),
        },
        liveTournamentEntry: {
            findUnique: jest.fn().mockResolvedValue({tournamentId: 1}),
            findUniqueOrThrow: jest.fn().mockResolvedValue({
                usedAt: new Date(), status: 'SCORING', rounds: [{roundNumber: 2, kills: 4}],
            }),
            findMany: jest.fn().mockResolvedValue([
                {
                    id: 1, memberId: 9, isRevival: false, competitionName: '选手', onStageAt: new Date(1),
                    rounds: [
                        {roundNumber: 1, publishedScore: score(6, 50_000)},
                        {roundNumber: 2, publishedScore: score(2, 60_000)},
                    ],
                },
                {
                    id: 2, memberId: 9, isRevival: true, competitionName: '选手', onStageAt: new Date(2),
                    rounds: [
                        {roundNumber: 1, publishedScore: score(4, 10_000)},
                        {roundNumber: 2, publishedScore: score(4, 20_000)},
                    ],
                },
            ]),
            update: jest.fn(),
        },
        liveTournamentRound: {update: jest.fn()},
    };
    await publishTournamentRound(tx as any, 2, 2);
    const snapshot = tx.liveTournament.update.mock.calls[0][0].data.leaderboardSnapshot;
    expect(snapshot.version).toBe(4);
    expect(snapshot.overall).toEqual([expect.objectContaining({ticketId: 2, points: 8, fastestScoreElapsedMs: 10_000})]);
    expect(snapshot.byKills).toEqual([expect.objectContaining({ticketId: 2, kills: 4})]);
    expect(snapshot.byFirstKill).toEqual([expect.objectContaining({ticketId: 2, firstKillElapsedMs: 10_000})]);
});
