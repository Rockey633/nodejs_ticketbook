import crypto from 'node:crypto';
import type { DbClient, DbPool } from '../db/types.js';
import { ConflictError, UnauthorizedError } from '../utils/errors.js';
import {
  hashPassword,
  signAccessToken,
  verifyPassword,
  type UserRole,
} from '../utils/auth.js';

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: UserRole;
  created_at: Date | string;
}

function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export class AuthService {
  constructor(private readonly db: DbPool) {}

  async register(input: {
    name: string;
    email: string;
    password: string;
    role?: UserRole;
  }): Promise<{ user: PublicUser; token: string }> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.db.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1',
      [email]
    );
    if (existing.rows.length > 0) {
      throw new ConflictError('An account with this email already exists');
    }

    const passwordHash = await hashPassword(input.password);
    const role: UserRole = input.role ?? 'USER';
    const id = crypto.randomUUID();

    const res = await this.db.query<UserRow>(
      `INSERT INTO users (id, name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, email, password_hash, role, created_at`,
      [id, input.name.trim(), email, passwordHash, role]
    );

    const user = toPublicUser(res.rows[0]);
    const token = signAccessToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    return { user, token };
  }

  async login(input: {
    email: string;
    password: string;
  }): Promise<{ user: PublicUser; token: string }> {
    const email = input.email.trim().toLowerCase();
    const res = await this.db.query<UserRow>(
      `SELECT id, name, email, password_hash, role, created_at
       FROM users
       WHERE email = $1`,
      [email]
    );

    if (res.rows.length === 0) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const row = res.rows[0];
    const valid = await verifyPassword(input.password, row.password_hash);
    if (!valid) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const user = toPublicUser(row);
    const token = signAccessToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    return { user, token };
  }

  async getById(userId: string, client: DbClient = this.db): Promise<PublicUser | null> {
    const res = await client.query<UserRow>(
      `SELECT id, name, email, password_hash, role, created_at
       FROM users
       WHERE id = $1`,
      [userId]
    );
    return res.rows[0] ? toPublicUser(res.rows[0]) : null;
  }
}
