import { drawTournamentProvider, rankTournamentCompetitors } from './live-tournament.rules';

describe('tournament overall ranking', () => {
    it('uses the fastest first score immediately after total points', () => {
        const ranked = rankTournamentCompetitors([
            {
                ticketId: 1, checkedInToStageAtMs: 1,
                publishedRounds: [
                    {kills: 6, firstKillElapsedMs: 60_000, firstKillAtMs: 100_000},
                    {kills: 2, firstKillElapsedMs: 50_000, firstKillAtMs: 90_000},
                ],
            },
            {
                ticketId: 2, checkedInToStageAtMs: 2,
                publishedRounds: [
                    {kills: 4, firstKillElapsedMs: 10_000, firstKillAtMs: 80_000},
                    {kills: 4, firstKillElapsedMs: 20_000, firstKillAtMs: 85_000},
                ],
            },
        ]);
        expect(ranked.map(item => item.ticketId)).toEqual([2, 1]);
        expect(ranked[0]).toMatchObject({totalPoints: 8, bestKills: 4, fastestFirstKill: {elapsed: 10_000, at: 80_000}});
    });

    it('can rank an elapsed score even when historical absolute time is absent', () => {
        const ranked = rankTournamentCompetitors([
            {ticketId: 1, checkedInToStageAtMs: 1, publishedRounds: [{kills: 3, firstKillElapsedMs: 20_000, firstKillAtMs: null}]},
            {ticketId: 2, checkedInToStageAtMs: 2, publishedRounds: [{kills: 3, firstKillElapsedMs: 30_000, firstKillAtMs: 50_000}]},
        ]);
        expect(ranked.map(item => item.ticketId)).toEqual([1, 2]);
    });
});

describe('tournament provider draw', () => {
    it('avoids the previous provider while another valid provider is available', () => {
        const quotas = [
            {providerId: 1, minimum: 0, maximum: 2, drawn: 1},
            {providerId: 2, minimum: 0, maximum: 2, drawn: 0},
        ];
        expect(drawTournamentProvider(quotas, 3, 1)).toBe(2);
    });

    it('allows a consecutive draw only when quota feasibility requires it', () => {
        const quotas = [
            {providerId: 1, minimum: 2, maximum: 2, drawn: 0},
            {providerId: 2, minimum: 0, maximum: 2, drawn: 0},
        ];
        expect(drawTournamentProvider(quotas, 2, 1)).toBe(1);
    });

    it('never selects a provider who has reached the configured maximum', () => {
        const quotas = [
            {providerId: 1, minimum: 0, maximum: 2, drawn: 2},
            {providerId: 2, minimum: 0, maximum: 2, drawn: 1},
        ];
        expect(drawTournamentProvider(quotas, 1, 2)).toBe(2);
    });

    it('hard-excludes the provider being replaced during a redraw', () => {
        const quotas = [
            {providerId: 1, minimum: 0, maximum: 2, drawn: 0},
            {providerId: 2, minimum: 0, maximum: 2, drawn: 0},
        ];
        expect(drawTournamentProvider(quotas, 1, null, [1])).toBe(2);
    });

    it('rejects a redraw when no different provider can satisfy the quota', () => {
        const quotas = [{providerId: 1, minimum: 0, maximum: 2, drawn: 0}];
        expect(() => drawTournamentProvider(quotas, 1, null, [1]))
            .toThrow('暂无其他符合配额的服务者');
    });
});
