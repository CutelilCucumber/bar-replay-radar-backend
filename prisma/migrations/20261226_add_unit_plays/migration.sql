-- Micro Radar: per-unit "plays" table + bookkeeping columns on Match.
--
-- Written to be idempotent (IF NOT EXISTS everywhere) because production's schema has
-- drifted from the migration history (several Match columns were added outside of
-- migrations), so this must be safe to run with `prisma migrate deploy` OR by hand
-- with psql, and safe to re-run.
--
-- Everything here is additive: two nullable columns on Match (metadata-only change in
-- Postgres, no table rewrite) and a new table. Nothing existing is altered or dropped.

ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "unitPlaysAt" TIMESTAMP(3);
ALTER TABLE "Match" ADD COLUMN IF NOT EXISTS "unitCommandsAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "UnitPlay" (
    "id" BIGSERIAL NOT NULL,
    "matchId" TEXT NOT NULL,
    "unitId" INTEGER NOT NULL,
    "lifeIndex" INTEGER NOT NULL DEFAULT 0,
    "defName" TEXT NOT NULL,
    "isCommander" BOOLEAN NOT NULL DEFAULT false,
    "teamId" INTEGER NOT NULL,
    "playerName" TEXT NOT NULL,
    "allyTeam" TEXT NOT NULL,
    "color" TEXT,
    "builtBy" TEXT NOT NULL,
    "builderUnitId" INTEGER,
    "builderDefName" TEXT,
    "createdFrame" INTEGER NOT NULL,
    "completedFrame" INTEGER NOT NULL,
    "deathFrame" INTEGER,
    "killedByDefName" TEXT,
    "killedByPlayer" TEXT,
    "aliveSeconds" INTEGER NOT NULL,
    "damageDealt" DOUBLE PRECISION NOT NULL,
    "damageTaken" DOUBLE PRECISION NOT NULL,
    "damagePerCost" DOUBLE PRECISION NOT NULL,
    "experience" DOUBLE PRECISION NOT NULL,
    "rank" INTEGER NOT NULL DEFAULT 0,
    "kills" INTEGER NOT NULL DEFAULT 0,
    "killValue" INTEGER NOT NULL DEFAULT 0,
    "topKillDefName" TEXT,
    "metalCost" INTEGER NOT NULL DEFAULT 0,
    "mobile" BOOLEAN NOT NULL DEFAULT true,
    "distance" INTEGER,
    "idleSeconds" INTEGER,
    "idlePct" DOUBLE PRECISION,
    "commands" INTEGER,
    "apm" DOUBLE PRECISION,
    "builtX" INTEGER,
    "builtZ" INTEGER,
    "deathX" INTEGER,
    "deathZ" INTEGER,
    "gamemode" INTEGER NOT NULL,
    "playerCount" INTEGER NOT NULL,
    "averageOS" DOUBLE PRECISION NOT NULL,
    "startTime" TIMESTAMP(3) NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "matchScore" INTEGER NOT NULL,
    "standardGame" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "UnitPlay_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "UnitPlay_matchId_idx" ON "UnitPlay"("matchId");
CREATE INDEX IF NOT EXISTS "UnitPlay_defName_damageDealt_idx" ON "UnitPlay"("defName", "damageDealt");
CREATE INDEX IF NOT EXISTS "UnitPlay_defName_startTime_idx" ON "UnitPlay"("defName", "startTime");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UnitPlay_matchId_fkey') THEN
        ALTER TABLE "UnitPlay" ADD CONSTRAINT "UnitPlay_matchId_fkey"
            FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- Partial indexes for the unit sweeper's "next match to work on" lookups. Not
-- representable in schema.prisma; they're tiny (only rows still pending).
CREATE INDEX IF NOT EXISTS "Match_unitCommandsPending_idx" ON "Match"("processedAt")
    WHERE "unitPlaysAt" IS NOT NULL AND "unitCommandsAt" IS NULL;
CREATE INDEX IF NOT EXISTS "Match_unitPlaysPending_score_idx" ON "Match"("score")
    WHERE "unitPlaysAt" IS NULL;
CREATE INDEX IF NOT EXISTS "Match_unitPlaysPending_startTime_idx" ON "Match"("startTime")
    WHERE "unitPlaysAt" IS NULL;
