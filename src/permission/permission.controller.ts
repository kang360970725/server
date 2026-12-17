import {
    Controller,
    Get,
    Post,
    Patch,
    Delete,
    Body,
    Param,
    ParseIntPipe,
    UseGuards,
} from '@nestjs/common';
import { PermissionService } from './permission.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Permissions } from '../auth/decorators/permissions.decorator';

@Controller('permissions')
@UseGuards(JwtAuthGuard)
export class PermissionController {
    constructor(private readonly permissionService: PermissionService) {}

    @Get('tree/view')
    @UseGuards(PermissionsGuard)
    @Permissions('system:permission:page', 'system:role:page')
    readPermissionTree() {
        return this.permissionService.readPermissionTree();
    }

    @Get('tree')
    @UseGuards(PermissionsGuard)
    @Permissions('system:permission:page')
    getPermissionTree() {
        return this.permissionService.getPermissionTree();
    }

    @Post()
    @UseGuards(PermissionsGuard)
    @Permissions('system:permission:page')
    createPermission(@Body() data: any) {
        return this.permissionService.createPermission(data);
    }

    @Patch(':id')
    @UseGuards(PermissionsGuard)
    @Permissions('system:permission:page')
    updatePermission(@Param('id', ParseIntPipe) id: string, @Body() data: any) {
        return this.permissionService.updatePermission(+id, data);
    }

    @Delete(':id')
    @UseGuards(PermissionsGuard)
    @Permissions('system:permission:page')
    deletePermission(@Param('id', ParseIntPipe) id: string) {
        return this.permissionService.deletePermission(+id);
    }
}
