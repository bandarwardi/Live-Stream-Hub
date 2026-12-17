import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { ClientSession, Model, Types } from 'mongoose';
import { FirebaseService } from '../firebase/firebase.service';
import { User } from '../users/schemas/user.schema';
import { CreatePayoutMethodDto } from './dto/create-payout-method.dto';
import { UpdatePayoutMethodDto } from './dto/update-payout-method.dto';
import { PayoutMethod } from './schemas/payout-method.schema';

type MethodType = 'bank' | 'paypal' | 'local_wallet';
type EncryptedPayload = { ciphertext: string; iv: string; authTag: string; keyVersion: 1 };

@Injectable()
export class PayoutMethodsService {
  constructor(
    @InjectModel(PayoutMethod.name) private readonly methods: Model<PayoutMethod>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly firebase: FirebaseService,
    private readonly config: ConfigService,
  ) {}

  async create(userId: string, input: CreatePayoutMethodDto) {
    this.validateUserId(userId);
    await this.reauthenticate(userId, input.reauthToken, input.password);
    const type = input.type;
    const details = this.validateDetails(type, input.details);
    const encrypted = this.encrypt(details);
    const maskedDestination = this.maskDestination(type, details);
    const label = this.validateLabel(input.label);

    try {
      const saved = await this.methods.db.transaction(async session => {
        const user = await this.users.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } })
          .select('_id').session(session);
        if (!user) throw new ForbiddenException('Account unavailable');
        const hasDefault = await this.methods.exists({ owner: userId, isDefault: true, isDeleted: false }).session(session);
        const isDefault = input.isDefault === true || !hasDefault;
        if (isDefault) await this.unsetDefaults(userId, undefined, session);
        return new this.methods({ owner: userId, type, label, ...encrypted, maskedDestination,
          verificationStatus: 'unverified', isDefault, isDeleted: false }).save({ session });
      });
      return this.present(saved);
    } catch (error) {
      if ((error as any)?.code === 11000) throw new ConflictException('A default payout method was added at the same time. Refresh and retry.');
      throw error;
    }
  }

  async list(userId: string) {
    this.validateUserId(userId);
    await this.assertActiveUser(userId);
    const rows = await this.methods.find({ owner: userId, isDeleted: false })
      .sort({ isDefault: -1, createdAt: -1 }).exec();
    return rows.map(row => this.present(row));
  }

  async update(userId: string, id: string, input: UpdatePayoutMethodDto) {
    this.validateUserId(userId);
    this.validateMethodId(id);
    await this.reauthenticate(userId, input.reauthToken, input.password);
    if (input.label === undefined && input.details === undefined && input.isDefault === undefined) {
      throw new BadRequestException('No payout method changes provided');
    }
    const updates: Record<string, unknown> = {};
    if (input.label !== undefined) updates.label = this.validateLabel(input.label);
    if (input.details !== undefined) {
      const current = await this.methods.findOne({ _id: id, owner: userId, isDeleted: false }).select('+isDeleted').exec();
      if (!current) throw new NotFoundException('Payout method not found');
      const details = this.validateDetails(current.type as MethodType, input.details);
      Object.assign(updates, this.encrypt(details), { maskedDestination: this.maskDestination(current.type as MethodType, details) });
    }

    try {
      const saved = await this.methods.db.transaction(async session => {
        const method = await this.methods.findOne({ _id: id, owner: userId, isDeleted: false }).session(session);
        if (!method) throw new NotFoundException('Payout method not found');
        if (input.isDefault === true) {
          await this.unsetDefaults(userId, id, session);
          method.isDefault = true;
        } else if (input.isDefault === false) {
          method.isDefault = false;
        }
        if (updates.label !== undefined) method.label = updates.label as string;
        for (const key of ['encryptedDetails', 'iv', 'authTag', 'keyVersion', 'maskedDestination']) {
          if (updates[key] !== undefined) (method as any)[key] = updates[key];
        }
        await method.save({ session });
        return method;
      });
      return this.present(saved);
    } catch (error) {
      if ((error as any)?.code === 11000) throw new ConflictException('Another default payout method was selected. Refresh and retry.');
      throw error;
    }
  }

  async remove(userId: string, id: string, reauthToken?: string, password?: string) {
    this.validateUserId(userId);
    this.validateMethodId(id);
    await this.reauthenticate(userId, reauthToken, password);
    const removed = await this.methods.db.transaction(async session => {
      const method = await this.methods.findOneAndUpdate(
        { _id: id, owner: userId, isDeleted: false },
        { $set: { isDeleted: true, isDefault: false } },
        { session, returnDocument: 'after' },
      );
      if (!method) throw new NotFoundException('Payout method not found');
      return method;
    });
    return { id: String(removed._id), deleted: true };
  }

  // Store this encrypted value on a withdrawal so later edits or deletion of the
  // method cannot change where an already submitted request is paid.
  async snapshotForWithdrawal(userId: string, id: string, session?: ClientSession) {
    this.validateUserId(userId);
    this.validateMethodId(id);
    const method = await this.methods.findOne({ _id: id, owner: userId, isDeleted: false })
      .select('+encryptedDetails +iv +authTag').session(session ?? null);
    if (!method) throw new NotFoundException('Payout method not found');
    const details = this.decrypt(method);
    const encryptedSnapshot = this.encrypt({ owner: userId, methodId: String(method._id), type: method.type,
      label: method.label, details, capturedAt: new Date().toISOString() });
    return { methodId: String(method._id), type: method.type, label: method.label,
      maskedDestination: method.maskedDestination, verificationStatus: method.verificationStatus,
      destinationSnapshot: encryptedSnapshot };
  }

  // Keep this server-side. A future administrative payment processor must apply
  // its own authorization before opening a withdrawal snapshot.
  openWithdrawalSnapshot(snapshot: EncryptedPayload) {
    return this.decryptPayload(snapshot);
  }

  private async reauthenticate(userId: string, reauthToken?: string, password?: string) {
    const user = await this.users.findOne({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } })
      .select('+passwordHash firebaseUid authProvider').exec();
    if (!user) throw new ForbiddenException('Account unavailable');

    if (user.firebaseUid) {
      if (!reauthToken || reauthToken.length > 8192) throw new UnauthorizedException('Recent account verification is required');
      try {
        const token = await this.firebase.getAuth().verifyIdToken(reauthToken, true);
        const authTime = Number(token.auth_time);
        const ageSeconds = Math.floor(Date.now() / 1000) - authTime;
        if (token.uid !== user.firebaseUid || !Number.isSafeInteger(authTime) || ageSeconds < -30 || ageSeconds > 300) {
          throw new UnauthorizedException('Please verify your account again before changing payout details');
        }
        return;
      } catch (error) {
        if (error instanceof UnauthorizedException) throw error;
        throw new UnauthorizedException('Recent account verification failed');
      }
    }

    if (!user.passwordHash || !password || password.length > 256 || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new UnauthorizedException('Valid account password is required');
    }
  }

  private async assertActiveUser(userId: string) {
    const active = await this.users.exists({ _id: userId, isDeleted: { $ne: true }, isBanned: { $ne: true } });
    if (!active) throw new ForbiddenException('Account unavailable');
  }

  private async unsetDefaults(owner: string, exceptId: string | undefined, session: ClientSession) {
    await this.methods.updateMany({ owner, isDeleted: false, isDefault: true,
      ...(exceptId ? { _id: { $ne: exceptId } } : {}) }, { $set: { isDefault: false } }, { session });
  }

  private validateDetails(type: MethodType, input: Record<string, unknown>) {
    if (!['bank', 'paypal', 'local_wallet'].includes(type) || !input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Invalid payout details');
    }
    const allowed: Record<MethodType, string[]> = {
      bank: ['accountHolder', 'bankName', 'iban', 'accountNumber', 'swiftCode', 'countryCode'],
      paypal: ['email'],
      local_wallet: ['providerName', 'phoneNumber', 'countryCode'],
    };
    const details: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (!allowed[type].includes(key) || typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
        throw new BadRequestException('Invalid payout detail field');
      }
      details[key] = value.trim();
    }
    if (type === 'bank' && (!details.accountHolder || !details.bankName || !(details.iban || details.accountNumber))) {
      throw new BadRequestException('Bank details require account holder, bank name and IBAN or account number');
    }
    if (type === 'paypal' && (!details.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email))) {
      throw new BadRequestException('A valid PayPal email is required');
    }
    if (type === 'local_wallet' && (!details.providerName || !details.phoneNumber || !details.countryCode ||
        !/^[A-Z]{2}$/.test(details.countryCode))) {
      throw new BadRequestException('Local wallet details require provider, phone number and ISO country code');
    }
    return details;
  }

  private maskDestination(type: MethodType, details: Record<string, string>) {
    if (type === 'paypal') {
      const [name, domain] = details.email.split('@');
      return `${name.slice(0, 1)}***@${domain}`;
    }
    const destination = type === 'bank' ? (details.iban ?? details.accountNumber) : details.phoneNumber;
    const lastFour = destination.replace(/\s/g, '').slice(-4);
    return `••••${lastFour}`;
  }

  private validateLabel(value: string) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
      throw new BadRequestException('Payout method label must contain 1 to 80 characters');
    }
    return value.trim();
  }

  private validateUserId(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
  }

  private validateMethodId(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid payout method ID');
  }

  private key() {
    const configured = this.config.get<string>('PAYOUT_DATA_ENCRYPTION_KEY');
    if (!configured) throw new ServiceUnavailableException('Payout data encryption is not configured');
    const key = Buffer.from(configured, 'base64');
    if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== configured.trim().replace(/=+$/, '')) {
      throw new ServiceUnavailableException('PAYOUT_DATA_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
    }
    return key;
  }

  private encrypt(value: Record<string, unknown>): EncryptedPayload {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'), keyVersion: 1 };
  }

  private decrypt(method: PayoutMethod) {
    return this.decryptPayload({ ciphertext: method.encryptedDetails, iv: method.iv,
      authTag: method.authTag, keyVersion: method.keyVersion as 1 });
  }

  private decryptPayload(payload: EncryptedPayload) {
    if (payload.keyVersion !== 1) throw new ServiceUnavailableException('Unsupported payout data encryption key version');
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(payload.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, 'base64')), decipher.final()]);
      return JSON.parse(plain.toString('utf8'));
    } catch {
      throw new ServiceUnavailableException('Payout details could not be decrypted');
    }
  }

  private present(method: PayoutMethod) {
    return { id: String(method._id), type: method.type, label: method.label,
      maskedDestination: method.maskedDestination, verificationStatus: method.verificationStatus,
      isDefault: method.isDefault, createdAt: method.createdAt, updatedAt: method.updatedAt };
  }
}
