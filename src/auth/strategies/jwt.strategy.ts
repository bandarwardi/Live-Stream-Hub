import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../../users/users.service';
import { AdminsService } from '../../admins/admins.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private configService: ConfigService,
    private usersService: UsersService,
    private adminsService: AdminsService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_ACCESS_SECRET') as string,
    });
  }

  async validate(payload: any) {
    if (payload.isAdmin) {
      const admin = await this.adminsService.findById(payload.sub);
      if (!admin) throw new UnauthorizedException('Admin not found');
      return { userId: payload.sub, username: admin.username, isAdmin: true, role: admin.role };
    }
    
    const user = await this.usersService.findById(payload.sub);
    if (!user || user.isDeleted || user.isBanned) {
      throw new UnauthorizedException('User account is unavailable');
    }
    return { userId: payload.sub, username: payload.username };
  }
}
