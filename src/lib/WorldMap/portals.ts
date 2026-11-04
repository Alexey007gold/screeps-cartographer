import { config } from 'config';
import { CoordMap } from 'lib/Utils/CoordMap';
import { Codec } from 'screeps-utf15';
import { packCoordList, packRoomName, roomNameToCoords, unpackCoordList, unpackRoomName } from 'utils/packPositions';
import { isCenterRoom, isHighway } from './selectors';

const timeCodec = new Codec({ array: false, depth: 30 });

export interface PortalSet {
  room1: string;
  room2: string;
  expires?: number;
  portalMap: CoordMap;
}

export type RoomCoords = { wx: number; wy: number };

export interface PortalGraph {
  rooms: (RoomCoords & { links: RoomCoords[] })[];
}

const portalSetsByRoom = new Map<string, Map<string, PortalSet>>();
export const portalSets: ReadonlyMap<string, ReadonlyMap<string, PortalSet>> = portalSetsByRoom;

let nextExpiry = Infinity;
let portalSetsVersion = 0;
let portalGraph: PortalGraph | undefined;
let portalGraphVersion = -1;

export function getPortalGraph(): PortalGraph {
  if (portalGraph && portalGraphVersion === portalSetsVersion) return portalGraph;
  portalGraph = {
    rooms: [...portalSets.entries()].map(([room, links]) => ({
      ...roomNameToCoords(room),
      links: [...links.keys()].map(linked => roomNameToCoords(linked))
    }))
  };
  portalGraphVersion = portalSetsVersion;
  return portalGraph;
}

export function linkPortalSet(portalSet: PortalSet) {
  linkOneWay(portalSet.room1, portalSet.room2, portalSet);
  linkOneWay(portalSet.room2, portalSet.room1, portalSet);
  if (portalSet.expires !== undefined) nextExpiry = Math.min(nextExpiry, portalSet.expires);
  portalSetsVersion++;
}

function linkOneWay(from: string, to: string, portalSet: PortalSet) {
  const map = portalSetsByRoom.get(from) ?? new Map<string, PortalSet>();
  map.set(to, portalSet);
  portalSetsByRoom.set(from, map);
}

function unlinkPortalSet(room1: string, room2: string) {
  unlinkOneWay(room1, room2);
  unlinkOneWay(room2, room1);
  portalSetsVersion++;
}

function unlinkOneWay(from: string, to: string) {
  const map = portalSetsByRoom.get(from);
  if (!map) return;
  map.delete(to);
  if (map.size === 0) portalSetsByRoom.delete(from);
}

// deserialize portal sets after a global reset
Memory[config.MEMORY_PORTAL_PATH] ??= [];
for (const serializedPortalSet of Memory[config.MEMORY_PORTAL_PATH]) {
  linkPortalSet(deserializePortalSet(serializedPortalSet));
}
let cachedPortalSetsVersion = portalSetsVersion;

/**
 * Portal sets are linked both ways, so
 * .get(origin).get(destination) === .get(destination).get(origin)
 * (but the `room1` and `room2` don't necessarily correspond to the lookup order)
 */
export function scanPortals(room: string) {
  // only scan highways and center rooms to save CPU
  if (!isHighway(room) && !isCenterRoom(room)) return;

  const observedTargets = new Set<string>();
  for (const portalSet of collectIntrashardPortals(room)) {
    const known = portalSets.get(portalSet.room1)?.get(portalSet.room2);
    if (!known || !isSamePortalSet(known, portalSet)) linkPortalSet(portalSet);
    observedTargets.add(portalSet.room2);
  }

  // cleanup old portal sets
  for (const to of portalSets.get(room)?.keys() ?? []) {
    if (!observedTargets.has(to)) {
      // this connection has disappeared
      unlinkPortalSet(room, to);
    }
  }
}

export function cachePortals() {
  if (Game.time > nextExpiry) {
    removeExpiredPortalSets();
  }
  if (portalSetsVersion === cachedPortalSetsVersion) return;
  cachedPortalSetsVersion = portalSetsVersion;

  // serialize portal sets
  const allPortalSets = new Set<PortalSet>();
  Memory[config.MEMORY_PORTAL_PATH] = [];
  for (const portalSetMap of portalSets.values()) {
    for (const portalSet of portalSetMap.values()) {
      if (allPortalSets.has(portalSet)) continue;
      allPortalSets.add(portalSet);
      Memory[config.MEMORY_PORTAL_PATH].push(serializePortalSet(portalSet));
    }
  }
}

function isSamePortalSet(known: PortalSet, scanned: PortalSet) {
  if (known.expires !== scanned.expires || known.portalMap.size !== scanned.portalMap.size) return false;
  const knownSide = known.room1 === scanned.room1 ? known.portalMap : known.portalMap.reversed;
  for (const coord of scanned.portalMap.keys()) {
    if (!knownSide.has(coord)) return false;
  }
  return true;
}

function removeExpiredPortalSets() {
  nextExpiry = Infinity;
  for (const [room, portalSetMap] of portalSets) {
    for (const portalSet of portalSetMap.values()) {
      if (portalSet.expires === undefined || portalSet.room1 !== room) continue;
      if (portalSet.expires < Game.time) {
        unlinkPortalSet(portalSet.room1, portalSet.room2);
      } else {
        nextExpiry = Math.min(nextExpiry, portalSet.expires);
      }
    }
  }
}

/**
 * A room may have many portals, but these will generally link to only
 * a few other rooms. This function will serialize the origin room,
 * target room, and source and destination coords for each portal pair.
 *
 * This assumes:
 * 1. A portal's destination square always has a reverse portal on the
 *    other side
 * 2. All portals to a given target room have the same expiration
 */
function collectIntrashardPortals(room: string): PortalSet[] {
  if (!Game.rooms[room]) return [];

  // collect portal links by room target
  const portalSets = new Map<string, PortalSet>();
  for (const portal of Game.rooms[room].find(FIND_STRUCTURES, {
    filter: { structureType: STRUCTURE_PORTAL }
  }) as StructurePortal[]) {
    if (!(portal.destination instanceof RoomPosition)) continue; // ignore intershard portals

    const mapping = portalSets.get(portal.destination.roomName) ?? {
      room1: room,
      room2: portal.destination.roomName,
      portalMap: new CoordMap()
    };
    portalSets.set(portal.destination.roomName, mapping);
    mapping.portalMap.set(portal.pos, portal.destination);
    if (portal.ticksToDecay) {
      mapping.expires = Game.time + portal.ticksToDecay;
    } else {
      delete mapping.expires;
    }
  }

  return [...portalSets.values()];
}

/**
 * Format:
 *
 * 1. Origin room (2 chars, packed)
 * 2. Target room (2 chars, packed)
 * 3. Expiration ()
 */
function serializePortalSet(portalSet: PortalSet) {
  let serialized = '';

  // serialize rooms
  serialized += packRoomName(portalSet.room1);
  serialized += packRoomName(portalSet.room2);
  serialized += timeCodec.encode(portalSet.expires ?? 0);
  serialized += packCoordList([...portalSet.portalMap.entries()].flat());
  return serialized;
}

function deserializePortalSet(serialized: string): PortalSet {
  const origin = unpackRoomName(serialized.slice(0, 3));
  const target = unpackRoomName(serialized.slice(3, 6));
  const expires = timeCodec.decode(serialized.slice(6, 8));
  const portalMap = new CoordMap();
  const unpackedCoords = unpackCoordList(serialized.slice(8));
  for (let i = 0; i < unpackedCoords.length; i += 2) {
    portalMap.set(unpackedCoords[i], unpackedCoords[i + 1]);
  }

  return {
    room1: origin,
    room2: target,
    expires: expires !== 0 ? expires : undefined,
    portalMap
  };
}

export function describeExitRooms(room: string): string[] {
  return Object.values(Game.map.describeExits(room) ?? {});
}

export function describeExitsWithPortals(room: string): string[] {
  // initial set with normal room exits
  const exits = new Set(describeExitRooms(room));

  // add portals to set
  const portalSetMap = portalSets.get(room);
  if (!portalSetMap) return [...exits];
  for (const linkedRoom of portalSetMap.keys()) {
    exits.add(linkedRoom);
  }
  return [...exits];
}
