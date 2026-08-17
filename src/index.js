const ACTIVE_TTL = 12; // 초
const CACHE_TTL = 86400; // 게임 이름/아이콘 캐시 24시간

const ACTIVE_PREFIX = "active:";
const GAME_PREFIX = "game:";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // CORS
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    try {
      if (url.pathname === "/api/heartbeat") {
        if (request.method !== "POST") {
          return json(
            {
              error: "Method Not Allowed",
            },
            405
          );
        }

        return await heartbeat(request, env);
      }

      if (url.pathname === "/api/games") {
        if (request.method !== "GET") {
          return json(
            {
              error: "Method Not Allowed",
            },
            405
          );
        }

        return await getGames(env);
      }

      if (url.pathname === "/api/health") {
        return json({
          ok: true,
          time: Date.now(),
        });
      }

      return json(
        {
          error: "Not Found",
        },
        404
      );
    } catch (error) {
      console.error(error);

      return json(
        {
          error: "Internal Server Error",
          message: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  },
};


/* =========================================================
   HEARTBEAT
========================================================= */

async function heartbeat(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json(
      {
        error: "Invalid JSON",
      },
      400
    );
  }

  const placeId = Number(body?.placeId);

  if (!Number.isInteger(placeId) || placeId <= 0) {
    return json(
      {
        error: "Invalid placeId",
      },
      400
    );
  }

  const activeKey = `${ACTIVE_PREFIX}${placeId}`;
  const gameKey = `${GAME_PREFIX}${placeId}`;

  /*
   * -------------------------------------------------------
   * 1. 캐시된 게임 정보 확인
   * -------------------------------------------------------
   */

  let cachedGame = await env.GAME_CACHE.get(gameKey, "json");

  /*
   * -------------------------------------------------------
   * 2. 최초 발견된 PlaceId라면 Roblox API 조회
   * -------------------------------------------------------
   */

  if (!cachedGame) {
    cachedGame = await fetchRobloxGame(placeId);

    if (!cachedGame) {
      return json(
        {
          error: "Unable to fetch Roblox game",
          placeId,
        },
        502
      );
    }

    /*
     * 이름 + 아이콘은 캐시.
     * 동접자 수는 캐시하지 않는다.
     */

    await env.GAME_CACHE.put(
      gameKey,
      JSON.stringify({
        placeId: cachedGame.placeId,
        universeId: cachedGame.universeId,
        name: cachedGame.name,
        icon: cachedGame.icon,
      }),
      {
        expirationTtl: CACHE_TTL,
      }
    );
  }

  /*
   * -------------------------------------------------------
   * 3. 현재 동접자 수만 Roblox API에서 갱신
   * -------------------------------------------------------
   */

  const playing = await fetchPlayingCount(cachedGame.universeId);

  /*
   * -------------------------------------------------------
   * 4. 활성 서버 데이터 저장
   *
   * TTL 12초.
   * Roblox가 10초마다 heartbeat를 보내면
   * 매번 TTL이 다시 12초로 연장된다.
   * -------------------------------------------------------
   */

const now = Date.now();

  const activeData = {
    placeId: cachedGame.placeId,
    universeId: cachedGame.universeId,
    name: cachedGame.name,
    icon: cachedGame.icon,
    playing,
    lastHeartbeat: now,
    expiresAt: now + 12000,
  };

  await env.ACTIVE_GAMES.put(
    activeKey,
    JSON.stringify(activeData),
    {
      expirationTtl: 60,
    }
  );

  return json({
    ok: true,
    placeId,
    playing,
    expiresIn: ACTIVE_TTL,
  });
}


/* =========================================================
   GET ACTIVE GAMES
========================================================= */

async function getGames(env) {
  const cacheList = await env.GAME_CACHE.list({
    prefix: GAME_PREFIX,
  });

  const now = Date.now();
  const games = [];

  for (const key of cacheList.keys) {

    const game =
      await env.GAME_CACHE.get(
        key.name,
        "json"
      );

    if (!game) {
      continue;
    }

    const active =
      await env.ACTIVE_GAMES.get(
        `${ACTIVE_PREFIX}${game.placeId}`,
        "json"
      );

    game.online =
      active &&
      active.expiresAt &&
      now < active.expiresAt;

    game.playing =
      active?.playing || 0;

    games.push(game);
  }

  games.sort((a, b) => {

    if (a.online !== b.online) {
      return b.online - a.online;
    }

    return (
      Number(b.playing || 0) -
      Number(a.playing || 0)
    );
  });

  return json({
    games,
    count: games.length,
    timestamp: now,
  });
}

/* =========================================================
   ROBLOX GAME INFORMATION
========================================================= */

async function fetchRobloxGame(placeId) {
  /*
   * 1. PlaceId → UniverseId
   */

  const universeResponse = await fetch(
    `https://apis.roblox.com/universes/v1/places/${placeId}/universe`,
    {
      method: "GET",
      headers: {
        "Accept": "application/json",
      },
    }
  );

  if (!universeResponse.ok) {
    const text = await universeResponse.text();

    console.error(
      "[Roblox] Universe API 오류:",
      universeResponse.status,
      text
    );

    return null;
  }

  const universeData = await universeResponse.json();

  const universeId = Number(universeData?.universeId);

  if (!Number.isInteger(universeId) || universeId <= 0) {
    console.error(
      "[Roblox] UniverseId를 찾을 수 없습니다:",
      universeData
    );

    return null;
  }


  /*
   * 2. UniverseId → 게임 정보
   */

  const gameResponse = await fetch(
    `https://games.roblox.com/v1/games?universeIds=${universeId}`,
    {
      method: "GET",
      headers: {
        "Accept": "application/json",
      },
    }
  );

  if (!gameResponse.ok) {
    const text = await gameResponse.text();

    console.error(
      "[Roblox] Game API 오류:",
      gameResponse.status,
      text
    );

    return null;
  }

  const gameData = await gameResponse.json();

  const game = gameData?.data?.[0];

  if (!game) {
    console.error(
      "[Roblox] 게임 정보를 찾을 수 없습니다:",
      universeId
    );

    return null;
  }


  /*
   * 3. 게임 아이콘
   */

  let icon = null;

  try {
    const iconResponse = await fetch(
      `https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false`,
      {
        method: "GET",
        headers: {
          "Accept": "application/json",
        },
      }
    );

    if (iconResponse.ok) {
      const iconData = await iconResponse.json();

      icon =
        iconData?.data?.[0]?.imageUrl ??
        null;
    } else {
      console.error(
        "[Roblox] Thumbnail API 오류:",
        iconResponse.status,
        await iconResponse.text()
      );
    }
  } catch (error) {
    console.error(
      "[Roblox] Thumbnail 요청 실패:",
      error
    );
  }


  /*
   * 4. 캐시할 정보 반환
   */

  return {
    placeId: placeId,
    universeId: universeId,

    name: game.name || "Unknown Game",

    icon: icon,

    /*
     * 최초 조회 때 얻은 동접자도 같이 반환.
     * 이후 heartbeat에서는 별도로 갱신한다.
     */
    playing: Number(game.playing || 0),
  };
}
/* =========================================================
   ROBLOX PLAYING COUNT
========================================================= */

async function fetchPlayingCount(universeId) {
  try {
    const response = await fetch(
      `https://games.roblox.com/v1/games?universeIds=${universeId}`,
      {
        headers: {
          Accept: "application/json",
        },
      }
    );

    if (!response.ok) {
      console.error(
        "Roblox game API:",
        response.status,
        await response.text()
      );

      return 0;
    }

    const data = await response.json();

    const game = data?.data?.[0];

    if (!game) {
      return 0;
    }

    return Number(game.playing || 0);
  } catch (error) {
    console.error("Playing count error:", error);

    return 0;
  }
}


/* =========================================================
   RESPONSE
========================================================= */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}


function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
