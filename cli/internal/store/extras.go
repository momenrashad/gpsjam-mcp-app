// Copyright 2026 Claude and contributors. Licensed under Apache-2.0. See LICENSE.

package store

import (
	"context"
	"database/sql"
	"fmt"
)

// migrateExtras runs after the generated store migrations and before the
// schema-version stamp. It is the canonical place for novel-feature auxiliary
// tables that need to live in the local store.
//
// Edit this file when adding tables for novel commands. Keep migrations
// idempotent with CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS so
// every store open can safely re-run them.
func (s *Store) migrateExtras(ctx context.Context, conn *sql.Conn) error {
	migrations := []string{
		// GPS jamming analytics (hand-written; see internal/cli/jam_*.go).
		`CREATE TABLE IF NOT EXISTS jam_hex_day (
			h3 TEXT NOT NULL,
			date TEXT NOT NULL,
			lat REAL NOT NULL,
			lon REAL NOT NULL,
			aircraft INTEGER NOT NULL,
			bad_aircraft INTEGER NOT NULL,
			bad_pct REAL NOT NULL,
			level TEXT NOT NULL,
			PRIMARY KEY (h3, date)
		)`,
		`CREATE INDEX IF NOT EXISTS jam_hex_day_date ON jam_hex_day(date, level)`,
		`CREATE TABLE IF NOT EXISTS jam_day (
			date TEXT PRIMARY KEY,
			hexes INTEGER NOT NULL,
			synced_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS jam_watch (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			bbox TEXT NOT NULL,
			threshold_pct REAL NOT NULL,
			min_aircraft INTEGER NOT NULL,
			min_hexes INTEGER NOT NULL,
			created_at TEXT NOT NULL
		)`,
		// Drawn geofence of a watch: JSON [[lon,lat],...]; absent for bbox watches.
		`CREATE TABLE IF NOT EXISTS jam_watch_shape (
			watch_id TEXT PRIMARY KEY,
			polygon TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS jam_watch_state (
			watch_id TEXT PRIMARY KEY,
			state TEXT NOT NULL,
			last_date TEXT NOT NULL,
			hexes_over INTEGER NOT NULL,
			area_bad_pct REAL NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS jam_forecast_state (
			watch_id TEXT PRIMARY KEY,
			state TEXT NOT NULL,
			max_p REAL NOT NULL,
			peak_hour TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS jam_event (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			timestamp TEXT NOT NULL,
			data TEXT NOT NULL
		)`,
	}
	for _, m := range migrations {
		if _, err := conn.ExecContext(ctx, m); err != nil {
			return fmt.Errorf("extra migration failed: %w", err)
		}
	}
	return nil
}
