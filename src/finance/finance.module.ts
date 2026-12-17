import { SqbController } from './sqb.controller';
import { OperationsController } from './operations.controller';
import { Module } from '@nestjs/common';
import { FinanceController } from './finance.controller';
import { FinanceService } from './finance.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
    imports: [PrismaModule],
    controllers: [FinanceController, OperationsController, SqbController],
    providers: [FinanceService],
    exports: [FinanceService],
})
export class FinanceModule {}