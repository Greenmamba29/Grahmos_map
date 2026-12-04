import type { Facility } from '../types/facilities'

/**
 * Demo facilities shown before the live catalog or the offline cache is available.
 *
 * These are NOT real facilities: names are fictional, statuses and capacities are illustrative,
 * and every record is unverified. They sit around the default map centre (Nairobi,
 * VITE_MAP_INITIAL_LAT/LNG) so the map, filters and offline cache can be exercised without
 * a backend. Live data from Supabase (`nearby_facilities`) replaces them as soon as it loads.
 */
const DEMO_UPDATED = '2026-01-01T00:00:00Z'

const demo = (
  id: string,
  name: string,
  category: Facility['category'],
  lng: number,
  lat: number,
  status: Facility['status'],
  capacity: number | null,
): Facility => ({
  id: `demo-${id}`,
  name: `${name} (demo)`,
  category,
  coordinates: [lng, lat],
  capacity,
  status,
  isVerified: false,
  lastUpdated: DEMO_UPDATED,
})

export const demoFacilities: Facility[] = [
  demo('h1', 'Central District Hospital', 'hospital', 36.8065, -1.3006, 'operational', 1800),
  demo('h2', 'Eastside General Hospital', 'hospital', 36.8695, -1.2702, 'limited', 420),
  demo('h3', 'Westlands Community Clinic', 'hospital', 36.8048, -1.2650, 'operational', 60),
  demo('s1', 'Riverside Primary School', 'school', 36.8291, -1.2795, 'operational', 900),
  demo('s2', 'Hillcrest Secondary School', 'school', 36.7862, -1.3121, 'closed', 1200),
  demo('sh1', 'Civic Hall Emergency Shelter', 'shelter', 36.8219, -1.2864, 'operational', 350),
  demo('sh2', 'Stadium Relief Shelter', 'shelter', 36.8885, -1.3043, 'limited', 2500),
  demo('w1', 'North Reservoir Water Point', 'water', 36.8402, -1.2589, 'operational', null),
  demo('w2', 'Market Square Borehole', 'water', 36.8335, -1.2905, 'unknown', null),
  demo('p1', 'Industrial Area Substation', 'power', 36.8571, -1.3110, 'limited', null),
  demo('p2', 'Solar Microgrid Hub', 'power', 36.7745, -1.2832, 'operational', null),
  demo('c1', 'Mesh Relay Tower North', 'communications', 36.8158, -1.2533, 'operational', null),
  demo('c2', 'Mesh Relay Tower South', 'communications', 36.8274, -1.3236, 'operational', null),
]
