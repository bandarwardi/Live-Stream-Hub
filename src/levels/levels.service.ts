import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Level } from './schemas/level.schema';
import { CreateLevelDto } from './dto/create-level.dto';
import { UpdateLevelDto } from './dto/update-level.dto';
import { UsersService } from '../users/users.service';
import { Rewards } from '../transactions/rewards';

@Injectable()
export class LevelsService {
  constructor(
    @InjectModel(Level.name) private levelModel: Model<Level>,
    private readonly usersService: UsersService,
  ) {}

  async create(createLevelDto: CreateLevelDto, badgeUrl?: string): Promise<Level> {
    const existing = await this.levelModel.findOne({ level: createLevelDto.level });
    if (existing) throw new ConflictException(`Level ${createLevelDto.level} already exists`);

    const createdLevel = new this.levelModel({
      ...createLevelDto,
      badgeUrl,
    });
    return createdLevel.save();
  }

  async findAll(): Promise<Level[]> {
    return this.levelModel.find().sort({ level: 1 }).exec();
  }

  async findAllForAdmin(): Promise<Level[]> {
    return this.findAll();
  }

  async findById(id: string): Promise<Level> {
    if (!id || !Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid level ID');
    }
    const level = await this.levelModel.findById(id).exec();
    if (!level) {
      throw new NotFoundException(`Level with ID ${id} not found`);
    }
    return level;
  }

  async findByLevel(level: number): Promise<Level | null> {
    return this.levelModel.findOne({ level }).exec();
  }

  async findLevelForXP(xp: number): Promise<Level | null> {
    return this.levelModel
      .findOne({ minXP: { $lte: xp } })
      .sort({ level: -1 })
      .exec();
  }

  async update(id: string, updateLevelDto: UpdateLevelDto, badgeUrl?: string): Promise<Level> {
    const levelObj = await this.findById(id);
    
    if (updateLevelDto.level !== undefined && updateLevelDto.level !== levelObj.level) {
      const existing = await this.levelModel.findOne({ level: updateLevelDto.level });
      if (existing) throw new ConflictException(`Level ${updateLevelDto.level} already exists`);
      levelObj.level = updateLevelDto.level;
    }
    
    if (updateLevelDto.name !== undefined) levelObj.name = updateLevelDto.name;
    if (updateLevelDto.emoji !== undefined) levelObj.emoji = updateLevelDto.emoji;
    if (updateLevelDto.minXP !== undefined) levelObj.minXP = updateLevelDto.minXP;
    if (updateLevelDto.maxXP !== undefined) levelObj.maxXP = updateLevelDto.maxXP;
    if (updateLevelDto.color !== undefined) levelObj.color = updateLevelDto.color;
    if (updateLevelDto.rewardCoins !== undefined) levelObj.rewardCoins = updateLevelDto.rewardCoins;
    if (updateLevelDto.rewardDiamonds !== undefined) levelObj.rewardDiamonds = updateLevelDto.rewardDiamonds;
    if (updateLevelDto.rewardStoreItem !== undefined) levelObj.rewardStoreItem = updateLevelDto.rewardStoreItem;
    if (updateLevelDto.perks !== undefined) levelObj.perks = updateLevelDto.perks;
    if (badgeUrl !== undefined) levelObj.badgeUrl = badgeUrl;

    return levelObj.save();
  }

  async remove(id: string): Promise<void> {
    if (!id || !Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid level ID');
    }
    const result = await this.levelModel.deleteOne({ _id: id }).exec();
    if (result.deletedCount === 0) {
      throw new NotFoundException(`Level with ID ${id} not found`);
    }
  }

  /**
   * Process gaining XP from an event (gift, watch, stream, daily login)
   * Handles multi-level progression and awards coins, diamonds, and store items.
   */
  async processXPGain(userId: string, xpAmount: number, source: string) {
    const db = this.levelModel.db;
    const operation = new Types.ObjectId().toString();
    return db.transaction(session => new Rewards(db, session, operation).xp(userId, xpAmount, source));
  }

  /**
   * Get level progression details for a user
   */
  async getUserProgress(userId: string) {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid user ID');
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const currentXP = user.xp || 0;
    const currentLevelNum = user.currentLevel || 1;

    const currentLevel =
      (await this.findByLevel(currentLevelNum)) ||
      (await this.findLevelForXP(currentXP)) || {
        level: currentLevelNum,
        name: 'Seedling 🌱',
        minXP: 0,
        maxXP: 99,
        color: '#9E9E9E',
        badgeUrl: null,
      };

    const nextLevel = await this.findByLevel(currentLevel.level + 1);

    const xpForCurrentTier = currentXP - currentLevel.minXP;
    const xpNeededForNext = nextLevel ? nextLevel.minXP - currentLevel.minXP : 1;
    const progressPercent = nextLevel
      ? Math.min(100, Math.max(0, Math.round((xpForCurrentTier / xpNeededForNext) * 100)))
      : 100;

    return {
      userId,
      xp: currentXP,
      currentLevel,
      nextLevel: nextLevel || null,
      progressPercent,
      xpToNextLevel: nextLevel ? Math.max(0, nextLevel.minXP - currentXP) : 0,
      inventory: await this.usersService.getInventorySnapshot(userId),
    };
  }
}

